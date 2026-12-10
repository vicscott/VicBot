import type { Task } from "../types";
import { articleReadingCapability } from "./article-reading";
import type { Capability, CapabilityMatch } from "./types";

const capabilities = new Map<string, Capability>([[articleReadingCapability.id, articleReadingCapability]]);

export function registerCapability(capability: Capability): void {
  capabilities.set(capability.id, capability);
}

export function capabilityReady(task: Task): boolean {
  return capabilityForTask(task)?.ready(task) ?? false;
}

export function capabilityRequestId(task: Task): string | null {
  return task.meta.capabilityRequestId || task.meta.articleRequestId || null;
}

export function resetCapabilityRequest(target: Task | null, match: CapabilityMatch): Record<string, string> {
  const capability = capabilities.get(match.id);
  return {
    ...match.request.meta,
    capability: match.id,
    capabilityRequestId: match.request.meta.capabilityRequestId ?? crypto.randomUUID().replace(/-/g, "").slice(0, 16),
    capabilityPrepared: "0",
    ...(capability?.reset?.(target, match.request) ?? {}),
  };
}

export function capabilityForTask(task: Task): Capability | null {
  return capabilities.get(task.meta.capability ?? "")
    ?? (task.meta.articleReading === "1" ? articleReadingCapability : null);
}

export function recognizeCapability(text: string, language?: string | null): CapabilityMatch | null {
  for (const capability of capabilities.values()) {
    const match = capability.recognize(text, language);
    if (match) return match;
  }
  return null;
}

export function notifyMemoryRevision(note: Parameters<NonNullable<Capability["memoryRevised"]>>[0]): void {
  for (const capability of capabilities.values()) capability.memoryRevised?.(note);
}

export function capabilityCheck(task: Task, kind: string, check?: string): { ok: boolean; detail: string } | null {
  return capabilityForTask(task)?.check?.(task, kind, check) ?? null;
}
