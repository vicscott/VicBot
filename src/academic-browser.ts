import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { lookup as dnsLookup } from "node:dns/promises";
import { join } from "node:path";
import { egoAvailable } from "./browser-ego";
import { academicTarget, academicUrlAllowed } from "./academic-target";
import { academicProfile, egoAcademic } from "./academic-ego";
import { BROWSER, HOME } from "./config";
import { localHostname, privateAddress } from "./retrieval";

/**
 * The academic reading browser uses a separate Ego-Lite TaskSpace.
 * The person signs in by hand. Opening a publisher page does not extract content.
 * `readAcademic` only reads after a matching
 * handoff was confirmed, or after the person's session for that publisher was verified. Reading
 * uses a fresh page and validates the publisher origin and DOI before extracting content.
 */

export class AcademicError extends Error {}

export const ACADEMIC_DIR = join(HOME, "academic");
const APPROVALS_PATH = join(ACADEMIC_DIR, "ego-sessions.json");

const HANDOFF_MS = 20 * 60_000;
const VERIFY_MS = 15 * 60_000;
const MAX_HTML = 8 * 1024 * 1024;
const MAX_PDF = 20 * 1024 * 1024;

export interface AcademicPage {
  /** Navigate to an absolute, already-validated publisher URL and return the final URL. */
  goto(url: string): Promise<{ status: number | null; url: string }>;
  /** The page as the person sees it, after navigation. Never called during handoff. */
  inspect(): Promise<{ html: string; title: string; loginWall: boolean; pdfUrl: string | null }>;
  /** Fetch through the signed-in page's context. Redirects are validated by the engine. */
  handOff?(): Promise<void>;
  resume?(): Promise<void>;
  fetchPdf(url: string): Promise<{ status: number | null; contentType: string | null; bytes: Uint8Array }>;
}

export interface AcademicSession {
  page: AcademicPage;
  close(): Promise<void>;
}

/** Tests may supply a deterministic stand-in for Ego-Lite. */
export type AcademicEngine = {
  open(doi: string): Promise<AcademicSession>;
};

export type AcademicTargets = {
  target: (doi: string) => string | null;
  allowed: (doi: string, url: string) => boolean;
};

let engine: AcademicEngine | null = null;
let targets: AcademicTargets | null = null;

/** Test seam: an engine that never starts a browser. */
export function setAcademicEngine(next: AcademicEngine | null): void {
  engine = next;
}

/** Test seam: pin the publisher canonicaliser instead of the checked-in target module. */
export function setAcademicTargets(next: AcademicTargets | null): void {
  targets = next;
}

interface Handoff {
  taskId: string;
  requestId: string;
  doi: string;
  host: string;
  expiresAt: number;
  confirmed: boolean;
  /** Hashed device/channel that confirmed the handoff; null until the first read names one. */
  ownerHash: string | null;
}

interface Approval {
  host: string;
  lastVerifiedAt: number;
  /** Only the hash is stored so one sender's automatic reuse does not leak to another. */
  ownerHash: string | null;
}

interface PendingVerification {
  taskId: string;
  requestId: string;
  doi: string;
  host: string;
  ownerHash: string | null;
  readAt: number;
  generation: number;
}

let handoff: Handoff | null = null;
let session: AcademicSession | null = null;
let inFlight = 0;
let expiryTimer: ReturnType<typeof setTimeout> | null = null;
/** Bumped by clearAcademic so a mark after a wipe cannot re-approve the removed session. */
let generation = 0;
const pending = new Map<string, PendingVerification>();

const ownerHashOf = (owner: string | undefined): string | null => {
  const clean = (owner ?? "").trim();
  return clean ? createHash("sha256").update(JSON.stringify([academicProfile() ?? null, clean])).digest("hex") : null;
};

/** One operation at a time: a handoff owns the profile, so two runs cannot share it. */
let queue: Promise<unknown> = Promise.resolve();

function serial<T>(task: () => Promise<T>): Promise<T> {
  inFlight += 1;
  const run = queue.then(task, task);
  queue = run.then(
    () => {
      inFlight = Math.max(0, inFlight - 1);
    },
    () => {
      inFlight = Math.max(0, inFlight - 1);
    },
  );
  return run;
}

const normalDoi = (doi: string): string => doi.trim();

function resolveTarget(doi: string): { doi: string; target: string; host: string } {
  const clean = normalDoi(doi);
  if (!clean) throw new AcademicError("the request has no DOI");
  const target = targets ? targets.target(clean) : academicTarget(clean);
  if (!target) throw new AcademicError("no trusted publisher page was found for that DOI");
  let parsed: URL;
  try {
    parsed = new URL(target);
  } catch {
    throw new AcademicError("the publisher page has no valid address");
  }
  return { doi: clean, target, host: parsed.hostname.toLowerCase() };
}

function urlAllowed(doi: string, url: string): boolean {
  try {
    return targets ? targets.allowed(doi, url) : academicUrlAllowed(doi, url);
  } catch {
    return false;
  }
}

const hostVerdicts = new Map<string, { ok: boolean; at: number }>();
const HOST_TTL = 60_000;

async function publicHttps(raw: string): Promise<boolean> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.protocol !== "https:" || url.username || url.password) return false;
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (!host || localHostname(host)) return false;
  const cached = hostVerdicts.get(host);
  if (cached && Date.now() - cached.at < HOST_TTL) return cached.ok;
  const record = (ok: boolean): boolean => {
    hostVerdicts.set(host, { ok, at: Date.now() });
    if (hostVerdicts.size > 256) hostVerdicts.clear();
    return ok;
  };
  if (host.includes(":") || /^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return record(!privateAddress(host));
  try {
    const addresses = await Promise.race([
      dnsLookup(host, { all: true, verbatim: true }),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("lookup timed out")), 3000)),
    ]);
    return record(addresses.length > 0 && addresses.every(({ address }) => !privateAddress(address)));
  } catch {
    return record(false);
  }
}

// Institutional redirects can use federation, library or university-specific hostnames.
// Only the user can interact there. Reading and PDF download require a separate DOI check.
async function assertNavigable(raw: string): Promise<void> {
  if (!(await publicHttps(raw))) throw new AcademicError("the page left the public web");
}

export async function probeAcademic() { return academicStatus(); }

function readApprovals(): Approval[] {
  try {
    const raw = JSON.parse(readFileSync(APPROVALS_PATH, "utf8")) as unknown;
    if (!Array.isArray(raw)) return [];
    const now = Date.now();
    return raw
      .filter(
        (row): row is Approval =>
          !!row &&
          typeof row === "object" &&
          typeof (row as Approval).host === "string" &&
          typeof (row as Approval).lastVerifiedAt === "number" &&
          ((row as Approval).ownerHash === null || typeof (row as Approval).ownerHash === "string"),
      )
      .filter((row) => row.lastVerifiedAt > 0 && row.lastVerifiedAt <= now)
      .map((row) => ({ host: row.host.toLowerCase(), lastVerifiedAt: row.lastVerifiedAt, ownerHash: row.ownerHash ?? null }));
  } catch {
    return [];
  }
}

function writeApprovals(rows: Approval[]): void {
  mkdirSync(ACADEMIC_DIR, { recursive: true, mode: 0o700 });
  chmodSync(ACADEMIC_DIR, 0o700);
  const temp = `${APPROVALS_PATH}.tmp`;
  writeFileSync(temp, `${JSON.stringify(rows, null, 2)}\n`, { mode: 0o600 });
  renameSync(temp, APPROVALS_PATH);
}

function approve(host: string, ownerHash: string | null): void {
  const rows = readApprovals().filter((row) => row.host !== host && row.ownerHash === ownerHash);
  rows.push({ host, lastVerifiedAt: Date.now(), ownerHash });
  writeApprovals(rows);
}

function approved(host: string, ownerHash: string | null): boolean {
  return readApprovals().some((row) => row.host === host && row.ownerHash === ownerHash);
}

async function closeSession(): Promise<void> {
  const current = session;
  session = null;
  if (!current) return;
  await current.close().catch(() => {});
}

function dropPending(host: string | null): void {
  for (const [key, entry] of pending) if (host === null || entry.host === host) pending.delete(key);
}

function clearHandoff(): void {
  handoff = null;
  if (expiryTimer) {
    clearTimeout(expiryTimer);
    expiryTimer = null;
  }
}

function armExpiry(ms: number): void {
  if (expiryTimer) clearTimeout(expiryTimer);
  expiryTimer = setTimeout(() => {
    void serial(expireHandoff);
  }, ms);
  (expiryTimer as { unref?: () => void }).unref?.();
}

async function expireHandoff(): Promise<void> {
  if (!handoff || handoff.expiresAt > Date.now()) return;
  dropPending(handoff.host);
  clearHandoff();
  await closeSession();
}

async function ensureSession(doi: string): Promise<AcademicPage> {
  if (handoff && session) return session.page;
  await closeSession();
  resolveTarget(doi);
  session = await (engine ?? egoAcademic).open(doi);
  return session.page;
}

/** Open the publisher landing page for a person to sign in. No page content is read. */
export async function beginAcademic(taskId: string, requestId: string, doi: string, owner?: string): Promise<void> {
  await serial(async () => {
    if (!BROWSER.enabled) throw new AcademicError("the browser is disabled");
    await expireHandoff();
    const resolved = resolveTarget(doi);
    if (handoff) {
      if (handoff.taskId === taskId && handoff.requestId === requestId && handoff.doi === resolved.doi) {
        if (!session) throw new AcademicError("the handoff is no longer active");
        return;
      }
      throw new AcademicError("another academic handoff is open");
    }
    try {
      // Re-authentication can switch institutional identities. Revoke earlier reuse grants first.
      generation++;
      dropPending(null);
      const ownerHash = ownerHashOf(owner);
      const keep = readApprovals().filter(row => ownerHash && row.ownerHash === ownerHash && row.host !== resolved.host);
      if (keep.length) writeApprovals(keep);
      else rmSync(APPROVALS_PATH, { force: true });
      const page = await ensureSession(resolved.doi);
      const landed = await page.goto(resolved.target);
      await assertNavigable(landed.url);
      await page.handOff?.();
      handoff = { taskId, requestId, doi: resolved.doi, host: resolved.host, expiresAt: Date.now() + HANDOFF_MS, confirmed: false, ownerHash };
      armExpiry(HANDOFF_MS);
    } catch (err) {
      await closeSession();
      if (err instanceof AcademicError) throw err;
      throw new AcademicError("the publisher page could not be opened");
    }
  });
}

/** Read the article after a matching confirmed handoff or a verified publisher session. */
export async function readAcademic(
  taskId: string,
  requestId: string,
  doi: string,
  mode: "confirm" | "reuse",
  active: () => boolean,
  owner?: string,
  hasBody?: (html: string) => boolean,
): Promise<{ html: string; pdf?: Uint8Array } | null> {
  const outcome = await serial(async () => {
    for (const [key, entry] of pending) if (Date.now() - entry.readAt > VERIFY_MS) pending.delete(key);
    if (!BROWSER.enabled || !active()) return null;
    await expireHandoff();
    const resolved = resolveTarget(doi);
    const ownerHash = ownerHashOf(owner);
    const matching = handoff && handoff.taskId === taskId && handoff.requestId === requestId && handoff.doi === resolved.doi ? handoff : null;
    if (handoff && !matching) return null;
    if (matching && matching.ownerHash !== null && matching.ownerHash !== ownerHash) return null;
    if (matching && matching.expiresAt <= Date.now()) {
      clearHandoff();
      await closeSession();
      return null;
    }
    if (mode === "confirm") {
      if (!matching || !session) return null;
    } else if (handoff || !ownerHash || !approved(resolved.host, ownerHash)) {
      return null;
    }
    try {
      const page = await ensureSession(resolved.doi);
      if (!active()) return null;
      if (matching) await page.resume?.();
      if (!active()) return null;
      const landed = await page.goto(resolved.target);
      if (!active()) return null;
      // The final destination must be this publisher's article or PDF for this DOI.
      if ((landed.status !== null && landed.status !== 200) || !urlAllowed(resolved.doi, landed.url) || !(await publicHttps(landed.url))) return null;
      const seen = await page.inspect();
      if (!active()) return null;
      if (seen.loginWall || !seen.html.trim()) return null;
      if (seen.html.length > MAX_HTML) return null;
      const html = seen.html;
      let pdf: Uint8Array | undefined;
      if (seen.pdfUrl && !hasBody?.(html) && urlAllowed(resolved.doi, seen.pdfUrl) && (await publicHttps(seen.pdfUrl))) {
        try {
          const file = await page.fetchPdf(seen.pdfUrl);
          if (file.status === 200 && file.bytes.byteLength > 0 && file.bytes.byteLength <= MAX_PDF) {
            const type = (file.contentType ?? "").toLowerCase();
            const signature = file.bytes.length >= 4 && file.bytes[0] === 0x25 && file.bytes[1] === 0x50 && file.bytes[2] === 0x44 && file.bytes[3] === 0x46;
            if (type.includes("pdf") || signature) pdf = file.bytes;
          }
        } catch {
          // The article HTML is still useful when the optional publisher PDF is not.
        }
      }
      if (mode === "confirm" && matching) {
        if (matching.expiresAt <= Date.now()) return null;
        matching.confirmed = true;
        matching.ownerHash = matching.ownerHash ?? ownerHash;
      }
      if (!active()) return null;
      pending.set(`${resolved.host}\u0000${ownerHash ?? ""}\u0000${resolved.doi}`, { taskId, requestId, doi: resolved.doi, host: resolved.host, ownerHash, readAt: Date.now(), generation });
      return pdf ? { html, pdf } : { html };
    } catch (err) {
      await closeSession();
      if (err instanceof AcademicError) throw err;
      throw new AcademicError("the publisher page could not be read");
    } finally {
      if (mode === "reuse" && session) await closeSession();
    }
  });
  return outcome;
}

/** Finish the managed Space. Ego-Lite owns the sign-in state. */
export async function finishAcademic(taskId: string, requestId: string): Promise<void> {
  await serial(async () => {
    if (handoff?.taskId !== taskId || handoff.requestId !== requestId) return;
    dropPending(handoff.host);
    clearHandoff();
    await closeSession();
  });
}

/** The parent marks a DOI verified only after checking the returned full text itself. */
export function markAcademicVerified(doi: string, owner?: string): void {
  try {
    const resolved = resolveTarget(doi);
    const ownerHash = ownerHashOf(owner);
    const key = `${resolved.host}\u0000${ownerHash ?? ""}\u0000${resolved.doi}`;
    for (const [entryKey, entry] of pending) if (Date.now() - entry.readAt > VERIFY_MS) pending.delete(entryKey);
    const entry = pending.get(key);
    if (!entry || entry.generation !== generation || Date.now() - entry.readAt > VERIFY_MS) return;
    if (handoff) {
      if (handoff.expiresAt <= Date.now()) return;
      if (handoff.doi !== resolved.doi || handoff.host !== resolved.host) return;
      if (handoff.ownerHash !== null && handoff.ownerHash !== ownerHash) return;
      handoff.confirmed = true;
    }
    pending.delete(key);
    approve(resolved.host, ownerHash);
  } catch {
    // A DOI without a publisher page cannot be approved.
  }
}

/** Close the current handoff. A request id scopes it to one attempt. */
export async function cancelAcademic(taskId: string, requestId?: string): Promise<void> {
  await serial(async () => {
    for (const [key, item] of pending) {
      if (item.taskId === taskId && (!requestId || item.requestId === requestId)) pending.delete(key);
    }
    if (!handoff || handoff.taskId !== taskId) return;
    if (requestId !== undefined && handoff.requestId !== requestId) return;
    dropPending(handoff.host);
    clearHandoff();
    await closeSession();
  });
}

/** Shutdown: close the browser, keep the profile and verified publishers for a restart. */
export async function closeAcademic(): Promise<void> {
  await serial(async () => {
    dropPending(null);
    clearHandoff();
    await closeSession();
  });
}

/** Revoke VicBot permissions without affecting Ego-Lite sign-ins. */
export async function clearAcademic(): Promise<void> {
  await serial(async () => {
    generation += 1;
    dropPending(null);
    clearHandoff();
    await closeSession();
    rmSync(APPROVALS_PATH, { force: true });
  });
}

/** Status exposes no URLs, cookies, owners or page text. */
export function academicStatus(): { available: boolean; busy: boolean; publishers: { host: string; lastVerifiedAt: number }[] } {
  const byHost = new Map<string, number>();
  for (const row of readApprovals()) byHost.set(row.host, Math.max(byHost.get(row.host) ?? 0, row.lastVerifiedAt));
  return {
    available: BROWSER.enabled && (!!engine || egoAvailable()),
    busy: inFlight > 0 || !!handoff,
    publishers: [...byHost].map(([host, lastVerifiedAt]) => ({ host, lastVerifiedAt })),
  };
}
