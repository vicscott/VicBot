import { connectionBase, RELAY_PATH } from "../../src/connection";
import { relayStream } from "../relay-stream";
import { tr } from "./dom";

const SERVER_KEY = "vicbot.serverUrl";
const TOKEN_KEY = "vicbot.token";

/** The page inside a phone app has no host of its own: its address is the app, not a VicBot. */
export const isNative: boolean = !!document.querySelector('meta[name="vicbot-native"]') || ["capacitor:", "ionic:", "file:"].includes(location.protocol);

function savedBase(): string {
  try {
    return connectionBase(localStorage.getItem(SERVER_KEY) ?? "");
  } catch {
    return "";
  }
}

// An embedded client delegates authenticated requests to its workspace owner.
const workspaceFetch = (window as Window & { vicbotWorkspaceFetch?: typeof fetch }).vicbotWorkspaceFetch;
export const hosted = !!workspaceFetch;
/** Empty when the page is served by the host it talks to. */
export const base = hosted ? "" : savedBase();
const url = (path: string) => `${base}${path}`;

export const token = (): string | null => (savedBase() === base ? localStorage.getItem(TOKEN_KEY) : null);

window.addEventListener("storage", (event) => {
  if ((event.key === SERVER_KEY || event.key === null) && savedBase() !== base) location.reload();
});

/** Moves the whole page to another host. The old credential goes first, so it can never reach the new address. */
export function changeConnection(next: string, issued: string | null): void {
  localStorage.removeItem(TOKEN_KEY);
  if (next) localStorage.setItem(SERVER_KEY, next);
  else localStorage.removeItem(SERVER_KEY);
  if (issued) localStorage.setItem(TOKEN_KEY, issued);
  history.replaceState(null, "", location.pathname);
  location.reload();
}

export class ApiError extends Error {
  constructor(message: string, readonly status: number, readonly code?: string) {
    super(message);
  }
}

let signedOut = () => {};
export function onSignedOut(listener: () => void): void {
  signedOut = listener;
}

interface Options {
  /** GET without a body and POST with one, unless said otherwise. */
  method?: "POST" | "PUT" | "DELETE";
  /** Sent as JSON, except a Blob, which is sent as it is. */
  body?: unknown;
  headers?: Record<string, string>;
  signal?: AbortSignal;
  /** Pins one credential for a whole delivery, even if another tab pairs again meanwhile. */
  credential?: string | null;
}

async function request(path: string, { method, body, headers, signal, credential = token() }: Options = {}): Promise<Response> {
  const raw = body instanceof Blob;
  const head = new Headers(headers);
  if (body !== undefined && !head.has("content-type")) head.set("content-type", raw ? body.type || "application/octet-stream" : "application/json");
  if (credential) head.set("authorization", `Bearer ${credential}`);
  const res = await (workspaceFetch ?? fetch)(url(path), {
    method: method ?? (body === undefined ? "GET" : "POST"),
    headers: head,
    body: body === undefined ? undefined : raw ? body : JSON.stringify(body),
    signal,
    // A redirect must never carry the token to another address.
    ...(credential ? { redirect: "error" as const } : {}),
  });
  if (res.ok) return res;
  if (res.status === 401) {
    // A slow 401 for an old token must not remove one paired since the request began.
    if (token() === credential) {
      localStorage.removeItem(TOKEN_KEY);
      signedOut();
    }
    throw new ApiError("pair this device first", 401);
  }
  const { error, code } = (await res.json().catch(() => ({}))) as { error?: string; code?: string };
  throw new ApiError(error ?? res.statusText, res.status, code);
}

export async function api<T>(path: string, options?: Options): Promise<T> {
  const res = await request(path, options);
  // An app shell or a sign-in wall can answer 200 with a page of its own. That is not VicBot speaking.
  return (await res.json().catch(() => {
    throw new ApiError(tr("这个地址没有以 VicBot 的方式回应", "This address did not answer as VicBot does"), 0);
  })) as T;
}

export const download = async (path: string, options?: Options): Promise<Blob> => (await request(path, options)).blob();

/** One event under a fresh delivery id. Messages use `say` in send.ts, which can be retried. */
export const act = <T>(event: Record<string, unknown>): Promise<T> => api<T>("/v1/events", { body: { ...event, id: crypto.randomUUID() } });

export async function pair(code: string, name: string): Promise<void> {
  const { token: issued } = await api<{ token: string }>("/v1/devices/pair", { body: { code, name } });
  localStorage.setItem(TOKEN_KEY, issued);
}

export interface Stream {
  readonly readyState: number;
  close(): void;
}

export function openStream(cursor: number, on: { open(): void; message(data: string): void; error(): void }): Stream {
  const path = `/v1/stream?cursor=${cursor}`;
  const credential = token();
  if (workspaceFetch || base.endsWith(RELAY_PATH)) return relayStream((signal) => request(path, { signal, credential }), on);
  const events = new EventSource(url(`${path}${credential ? `&token=${encodeURIComponent(credential)}` : ""}`));
  events.onopen = on.open;
  events.onmessage = (event) => on.message(event.data as string);
  events.onerror = on.error;
  return events;
}
