import type { Card } from "../src/types";
import { getLang, t } from "./i18n";

type MakeElement = <K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string) => HTMLElementTagNameMap[K];
type AcademicRequest = <T>(path: string, method?: "GET" | "DELETE") => Promise<T>;

/**
 * Institutional publisher access, as the host reports it.
 *
 * The state is deliberately narrow: an available flag, whether an operation is still running, and
 * the last time each publisher's access was verified. It is not a login state. A verified timestamp
 * says a check succeeded then; the browser or the university SSO may have ended the session since.
 */
export interface AcademicPublisher {
  host: string;
  lastVerifiedAt: number;
}

export interface AcademicAccessView {
  available: boolean;
  busy: boolean;
  publishers: AcademicPublisher[];
}

export const ACADEMIC_ACCESS_PATH = "/v1/academic-access";

/** Drop malformed rows rather than letting one bad publisher hide a working page. */
export function normalizeAcademicAccess(value: unknown): AcademicAccessView {
  if (!value || typeof value !== "object") throw new Error("institutional access returned no state");
  const record = value as Record<string, unknown>;
  if (typeof record.available !== "boolean" || typeof record.busy !== "boolean") {
    throw new Error("institutional access returned an unexpected state");
  }
  const verified = new Map<string, number>();
  for (const entry of Array.isArray(record.publishers) ? record.publishers : []) {
    if (!entry || typeof entry !== "object") continue;
    const row = entry as Record<string, unknown>;
    const host = typeof row.host === "string" ? row.host.trim().slice(0, 200) : "";
    const at = typeof row.lastVerifiedAt === "number" && Number.isFinite(row.lastVerifiedAt) && row.lastVerifiedAt > 0 ? row.lastVerifiedAt : 0;
    if (!host || !at) continue;
    // The same publisher may appear twice while background checks settle; the newest check wins.
    verified.set(host, Math.max(verified.get(host) ?? 0, at));
  }
  const publishers = [...verified].map(([host, lastVerifiedAt]) => ({ host, lastVerifiedAt })).sort((a, b) => b.lastVerifiedAt - a.lastVerifiedAt);
  return { available: record.available, busy: record.busy, publishers };
}

export function academicVerifiedAt(at: number): string {
  return new Date(at).toLocaleString(getLang() === "zh" ? "zh-CN" : "en", { dateStyle: "medium", timeStyle: "short" });
}

/**
 * Card option ids that the reading flow adds for institutional access. The ids are the contract with
 * the engine; the labels and the confirmation rule are the web client's job.
 */
const READING_OPTION_KEYS: Record<string, string> = {
  institution: "academicReadingInstitution",
  confirmed: "academicReadingConfirmed",
  "cancel-login": "academicReadingCancelLogin",
};

export function readingCardOptionLabel(option: { id: string; label: string }): string {
  const key = READING_OPTION_KEYS[option.id];
  return key ? t(key) : option.label;
}

/** A login card is the one that asks the person to confirm a completed browser sign-in. */
export function readingCardLogin(options: readonly { id: string }[]): boolean {
  const ids = new Set(options.map((option) => option.id));
  return ids.has("confirmed") && ids.has("cancel-login");
}

export function readingCardOffersInstitution(options: readonly { id: string }[]): boolean {
  return options.some((option) => option.id === "institution");
}

/** The queue label for a sign-in card, so a WeChat-origin task is recognisable in Decisions. */
export function readingCardQueueLabel(options: readonly { id: string }[]): string | null {
  return readingCardLogin(options) ? t("academicReadingLoginLabel") : null;
}

/** The explanation that belongs with the card, whether it was opened from chat or the web app. */
export function readingCardNoticeFromOptions(options: readonly { id: string }[]): string | null {
  if (readingCardLogin(options)) return t("academicReadingLoginHint");
  if (readingCardOffersInstitution(options)) return t("academicReadingInstitutionHint");
  return null;
}

export function readingCardNotice(card: Pick<Card, "data" | "options">): string | null {
  if (card.data?.readingStage === "login") return t("academicReadingLoginHint");
  return readingCardNoticeFromOptions(card.options);
}

export function readingCardNeedsWriteDevice(options: readonly { id: string }[]): boolean {
  return readingCardLogin(options);
}

/**
 * Chat may start an institutional flow, but it cannot confirm one. A numbered reply cannot prove the
 * person completed SSO in a browser, so confirmation stays in the paired web app.
 */
export function readingCardAnswerableInChat(optionId: string): boolean {
  return optionId !== "confirmed" && optionId !== "cancel-login";
}

/** Only full-scope web clients can confirm or cancel a browser handoff. */
export function readingCardOptionAllowed(optionId: string, scope: string | null | undefined): boolean {
  if (optionId === "institution") return scope === "full" || scope === "standard";
  return readingCardAnswerableInChat(optionId) || scope === "full";
}
