/**
 * Short-lived "scan to connect" sessions.
 *
 * Several connectors can be authorized by pointing a phone at the screen: Microsoft's device-code
 * sign-in, a Telegram bot chat, Feishu's app authorization, X's OAuth consent. They differ only in
 * what the QR encodes and how completion is detected, so this module owns the part they share — the
 * session, its expiry, the QR image and the poll — while each connector supplies the URL and a
 * `check` closure that asks its provider whether the person has finished.
 *
 * Sessions are memory only and one-shot. A scan is a few minutes of intent, not state worth
 * surviving a restart, and keeping it out of SQLite means an abandoned session cannot be replayed
 * later. Every session is bound to the connector that started it, so one plugin can never poll or
 * finish another's.
 */

const DEFAULT_TTL_MS = 5 * 60_000;
const MAX_SESSIONS = 24;

export type LinkState = "pending" | "done" | "error" | "expired";

export interface LinkOffer {
  id: string;
  provider: string;
  /** What the QR encodes: an authorization page, a check-in URL or a bot chat link. */
  url: string;
  /** A short code the page asks for after scanning (device-code flows). */
  code: string | null;
  /** PNG data URL. */
  qr: string;
  expiresAt: number;
  /** One sentence describing what to do after scanning. */
  instruction: string;
}

export interface LinkResult {
  state: LinkState;
  /** A message for the person: what is missing, what failed, or what was connected. */
  detail: string | null;
  /** Provider-specific payload for a finished session, handed back once. */
  value?: unknown;
}

/** What a connector's `check` returns. Pending keeps the session alive. */
export interface LinkProgress {
  state: LinkState;
  detail?: string | null;
  value?: unknown;
}

interface Session {
  id: string;
  provider: string;
  url: string;
  code: string | null;
  instruction: string;
  createdAt: number;
  expiresAt: number;
  state: LinkState;
  detail: string | null;
  value?: unknown;
  check?: () => Promise<LinkProgress>;
  /** One in-flight provider poll at a time: two UI tabs must not double-advance a login. */
  inflight?: Promise<LinkResult>;
  /** Set when the connector wants its background work stopped as soon as the session dies. */
  onAbandon?: () => void;
}

const sessions = new Map<string, Session>();

let counter = 0;

function sessionId(provider: string): string {
  counter += 1;
  // Random plus a counter: the id is a capability, so it must not be guessable from the clock.
  return `${provider.replace(/[^a-z0-9]/gi, "").slice(0, 12)}-${crypto.randomUUID().slice(0, 8)}-${counter.toString(36)}`;
}

/** Drops expired sessions so an abandoned scan cannot later be polled into a stale success. */
function sweep(now = Date.now()): void {
  for (const [id, session] of sessions) {
    if (session.expiresAt <= now) {
      session.state = "expired";
      session.onAbandon?.();
      sessions.delete(id);
    }
  }
  while (sessions.size > MAX_SESSIONS) {
    const oldest = [...sessions.values()].sort((a, b) => a.createdAt - b.createdAt)[0];
    if (!oldest) break;
    oldest.onAbandon?.();
    sessions.delete(oldest.id);
  }
}

export async function startScanLink(input: {
  provider: string;
  url: string;
  code?: string | null;
  instruction: string;
  ttlMs?: number;
  check?: () => Promise<LinkProgress>;
  /**
   * Runs when the session dies without finishing — expired, evicted or cancelled — so a connector
   * can stop whatever it started instead of leaving a poll loop behind.
   */
  onAbandon?: () => void;
}): Promise<LinkOffer> {
  sweep();
  const url = input.url.trim();
  if (!/^https?:\/\//i.test(url) && !/^tg:\/\//i.test(url)) throw new Error("a scan link must be an http(s) or tg:// URL");
  const id = sessionId(input.provider);
  const now = Date.now();
  const expiresAt = now + Math.max(30_000, Math.min(15 * 60_000, input.ttlMs ?? DEFAULT_TTL_MS));
  let qr: string;
  try {
    const QRCode = (await import("qrcode")).default;
    qr = await QRCode.toDataURL(url, { width: 280, margin: 2, errorCorrectionLevel: "M" });
  } catch (error) {
    throw new Error(`cannot render the QR code: ${(error as Error).message}`);
  }
  sessions.set(id, {
    id,
    provider: input.provider,
    url,
    code: input.code?.trim() || null,
    instruction: input.instruction,
    createdAt: now,
    expiresAt,
    state: "pending",
    detail: null,
    check: input.check,
    onAbandon: input.onAbandon,
  });
  return { id, provider: input.provider, url, code: input.code?.trim() || null, qr, expiresAt, instruction: input.instruction };
}

/** Written by a connector that learns the outcome on its own (a webhook, a background promise). */
export function settleScanLink(id: string, progress: LinkProgress): void {
  const session = sessions.get(id);
  if (!session) return;
  if (session.expiresAt <= Date.now()) {
    session.state = "expired";
    session.detail = "this scan expired";
    return;
  }
  session.state = progress.state;
  session.detail = progress.detail ?? null;
  if (progress.value !== undefined) session.value = progress.value;
}

/**
 * Asks the connector whether the person finished, and returns the session's state.
 *
 * A finished session is forgotten once its result has been read, so replaying the poll cannot repeat
 * a side effect the connector already performed.
 */
export async function pollScanLink(provider: string, id: string): Promise<LinkResult> {
  sweep();
  const session = sessions.get(id);
  if (!session || session.provider !== provider) {
    return { state: "expired", detail: "this scan is no longer active; start it again" };
  }
  if (session.expiresAt <= Date.now()) {
    session.onAbandon?.();
    sessions.delete(id);
    return { state: "expired", detail: "this scan expired; start it again" };
  }
  if (session.state === "pending" && session.check) {
    if (!session.inflight) {
      session.inflight = session.check()
        .then((progress) => {
          settleScanLink(id, progress);
          return { state: progress.state, detail: progress.detail ?? null, value: progress.value };
        })
        .catch((error: unknown) => {
          const detail = (error as Error).message ?? String(error);
          settleScanLink(id, { state: "error", detail });
          return { state: "error" as LinkState, detail };
        })
        .finally(() => {
          session.inflight = undefined;
        });
    }
    const result = await session.inflight;
    if (result.state === "done" || result.state === "error") sessions.delete(id);
    return result;
  }
  const result: LinkResult = { state: session.state, detail: session.detail, value: session.value };
  if (session.state !== "pending") {
    session.onAbandon?.();
    sessions.delete(id);
  }
  return result;
}

/** The person dismissed the scan: stop the connector's work and forget the session. */
export function cancelScanLink(provider: string, id: string): boolean {
  const session = sessions.get(id);
  if (!session || session.provider !== provider) return false;
  session.onAbandon?.();
  sessions.delete(id);
  return true;
}

/** Sessions a connector currently has open; used by its view to resume an in-flight scan. */
export function openScanLinks(provider: string): { id: string; url: string; expiresAt: number; code: string | null; instruction: string }[] {
  sweep();
  return [...sessions.values()]
    .filter((session) => session.provider === provider && session.state === "pending")
    .map((session) => ({ id: session.id, url: session.url, expiresAt: session.expiresAt, code: session.code, instruction: session.instruction }));
}

/** Tests and uninstall: drop every session, running each connector's cleanup. */
export function resetScanLinks(): void {
  for (const session of sessions.values()) session.onAbandon?.();
  sessions.clear();
}
