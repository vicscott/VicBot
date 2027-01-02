import { connectionBase } from "../../src/connection";
import { desktopBridge } from "./desktop";
import { Directory, PREFIX, sameSession, scopedPath, summaryOf, WorkspaceError, type Workspace } from "../workspaces";
import { relayStream } from "../relay-stream";
import { uuid } from "./uuid";
import { tr } from "./dom";

/** The page inside a phone app has no host of its own: its address is the app, not a VicBot. */
export const isNative: boolean =
  !!document.querySelector('meta[name="vicbot-native"]') || ["capacitor:", "ionic:", "file:"].includes(location.protocol);

// An embedded client delegates authenticated requests to its workspace owner.
const workspaceFetch = (window as Window & { vicbotWorkspaceFetch?: typeof fetch }).vicbotWorkspaceFetch;
export const hosted = !!workspaceFetch;
export const directory = new Directory(localStorage);
if (!hosted) directory.init(isNative);
const requested = new URLSearchParams(location.search).get("workspace");
const selected = !hosted && (directory.get(requested ?? directory.preferred) ?? directory.get("home") ?? directory.list()[0]);
export const current: Workspace = selected || { id: hosted ? "hosted" : "onboarding", base: "", credential: null };
export const base = current.base;
export const token = () => current.credential;
export const workspaceQuery = selected ? `?workspace=${current.id}` : "";
if (selected && requested !== current.id && location.pathname !== "/relay/") {
  const u = new URL(location.href);
  u.searchParams.set("workspace", current.id);
  if (requested !== null) {
    u.hash = "/talk";
    u.search = workspaceQuery;
  }
  history.replaceState(null, "", u);
}
const valid = () => hosted || sameSession(current, directory.get(current.id));
function checkWindow() {
  if (selected && !valid()) location.reload();
}
window.addEventListener("storage", (e) => {
  if (!e.key || e.key === PREFIX + current.id) checkWindow();
});
window.addEventListener("pageshow", checkWindow);
const savedRoute = (row: Workspace) => `vicbot.route.${row.id}.${row.hostId}.${row.device}`;
export function switchTo(row: Workspace, route?: string, separate = false) {
  if (!sameSession(row, directory.get(row.id))) return location.reload();
  const target = route ?? sessionStorage.getItem(savedRoute(row)) ?? "#/talk";
  const url = `${location.pathname}?workspace=${row.id}${target.startsWith("#/") ? target : "#/talk"}`;
  if (separate) {
    const desktop = desktopBridge();
    if (desktop) {
      void desktop.openWorkspaceWindow(new URL(url, location.href).href);
    } else {
      window.open(url, "_blank", "noopener,noreferrer");
    }
    return;
  }
  if (location.hash.startsWith("#/")) {
    sessionStorage.setItem(savedRoute(current), location.hash);
    const thread = document.querySelector(".thread-scroll");
    if (thread) sessionStorage.setItem(savedRoute(current) + ".scroll", JSON.stringify([location.hash, thread.scrollTop]));
  }
  if (row.id === current.id) {
    history.replaceState(null, "", url);
    location.reload();
  } else location.assign(url);
}
export function restoreScroll(node: HTMLElement) {
  const key = savedRoute(current) + ".scroll";
  const saved = sessionStorage.getItem(key);
  if (!saved) return;
  sessionStorage.removeItem(key);
  const [route, top] = JSON.parse(saved);
  if (route === location.hash && Number.isFinite(top)) node.scrollTop = top;
}
export async function changeConnection(next: string, issued: string | null) {
  const target = connectionBase(next);
  if (!target && !issued) {
    if (isNative) {
      directory.remove(current.id);
      location.replace(location.pathname);
      return;
    }
    return switchTo(directory.get("home")!);
  }
  const row = { id: "", base: target, credential: issued };
  const summary = await summaryOf(row).catch(() => {
    throw new Error(tr("无法核对工作区，请检查主机版本和访问权限。", "Cannot verify workspace. Check the host version and permissions."));
  });
  switchTo(directory.add(target, issued, summary));
}
let ready: Promise<void> | undefined;
let resolveScope: (scope: string) => void;
export const storageScope = new Promise<string>((resolve) => {
  resolveScope = resolve;
});
if (hosted) resolveScope!("");
function verify() {
  if (hosted) return;
  return (ready ??= summaryOf(current)
    .then((s) => {
      if (!valid()) throw new WorkspaceError(409);
      if (!current.hostId || (s.hostName && current.hostName !== s.hostName)) {
        Object.assign(current, directory.update(current, {
          hostId: s.hostId,
          device: s.device,
          ...(s.hostName ? { hostName: s.hostName } : {}),
        }));
      }
      resolveScope(JSON.stringify([current.id, s.hostId, s.device]));
    })
    .catch((err) => {
      ready = undefined;
      if (err instanceof WorkspaceError && [401, 409].includes(err.status)) {
        signOut();
        throw new ApiError("Workspace unavailable", 401);
      }
      throw err;
    }));
}
function signOut() {
  if (valid() && !hosted && !current.expired) {
    directory.update(current, { credential: null, expired: true });
    // Discard rendered conversations and close the revoked stream in this window too.
    location.reload();
    return;
  }
  signedOut();
}

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
  ) {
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
  await verify();
  if (!valid() || current.expired || credential !== token()) throw new ApiError("Workspace changed", 401);
  const raw = body instanceof Blob;
  const head = new Headers(headers);
  if (body !== undefined && !head.has("content-type"))
    head.set("content-type", raw ? body.type || "application/octet-stream" : "application/json");
  if (credential) head.set("authorization", `Bearer ${credential}`);
  const res = await (workspaceFetch ?? fetch)(hosted ? path : base + scopedPath(path, current), {
    method: method ?? (body === undefined ? "GET" : "POST"),
    headers: head,
    body: body === undefined ? undefined : raw ? body : JSON.stringify(body),
    signal,
    // A redirect must never carry the token to another address.
    ...(credential ? { redirect: "error" as const } : {}),
  });
  if (!valid()) throw new ApiError("Workspace changed", 401);
  if (res.ok) return res;
  if (res.status === 401) {
    // A slow 401 for an old token must not remove one paired since the request began.
    if (token() === credential) signOut();
    throw new ApiError("pair this device first", 401);
  }
  const { error, code } = (await res.json().catch(() => ({}))) as { error?: string; code?: string };
  if (code === "workspace_changed") signOut();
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
export const act = <T>(event: Record<string, unknown>): Promise<T> => api<T>("/v1/events", { body: { ...event, id: uuid() } });

export async function pair(code: string, name: string): Promise<void> {
  const res = await fetch(`${base}/v1/devices/pair`, {
    method: "POST",
    redirect: "error",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ code, name }),
  });
  const reply = (await res.json()) as { token?: string };
  if (!res.ok || !reply.token?.startsWith("vb_")) throw new Error(tr("配对失败，请使用新的配对码。", "Pairing failed. Use a new code."));
  await changeConnection(base, reply.token);
}

export interface Stream {
  readonly readyState: number;
  close(): void;
}

export function openStream(cursor: number, on: { open(): void; message(data: string): void; error(): void }): Stream {
  const path = `/v1/stream?cursor=${cursor}`;
  const credential = token();
  return relayStream((signal) => request(path, { signal, credential }), on);
}
