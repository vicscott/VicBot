import type { Check, Contract, MemoryWrite, Scope, Task } from "../types";
import type { LongNote } from "../wake/memory";

export interface CapabilityActor {
  device: string;
  scope: Scope;
}

export interface CapabilityRequest {
  text: string;
  language: string | null;
  goal: string;
  meta: Record<string, string>;
  delivery: string;
  route?: "explore" | "build" | "operate";
  effort?: "quick" | "standard" | "deep";
  web?: boolean;
  shape?: "single";
  contract?: Contract;
}

export interface CapabilityMatch {
  id: string;
  version: string;
  request: CapabilityRequest;
  permissions: { network: boolean; libraryWrite: boolean; memoryCandidate: boolean };
}

export interface CapabilityContext {
  name: string;
  text: string;
  source?: string;
  chars?: number;
}

export interface CapabilityCheck {
  id: string;
  ok: boolean;
  detail: string;
  kind?: Check["kind"];
  blocking?: boolean;
}

export interface CapabilityStep {
  key: string;
  title: string;
  done: boolean;
  reason: string | null;
  checkIds?: string[];
}

export interface CapabilitySay {
  ts: number;
  from: string;
  to: string;
  text: string;
  tone: "plain" | "ok" | "bad" | "ask";
  taskId: string | null;
  markdown?: boolean;
}

export interface CapabilityBoardView {
  kind: string;
  goal?: string;
  language?: string;
  delivery?: string;
  memory?: string | null;
  initialDeliverable?: string;
  doneWhen?: string;
  scopeLabel?: string;
  scope?: string;
}

export interface CapabilityDelivery {
  result: string;
  checks: CapabilityCheck[];
}

export interface CapabilityHost {
  commitMemory(taskId: string, writes: MemoryWrite[], opts?: { origin?: "plugin"; sourceRef?: string; requireDone?: boolean }): string[];
  proposeMemory(taskId: string, writes: MemoryWrite[], sourceRef: string): ("accept" | "reject" | null)[];
}

export interface Capability {
  id: string;
  version: string;
  permissions: CapabilityMatch["permissions"];
  recognize(text: string, language?: string | null): CapabilityMatch | null;
  ready(task: Task): boolean;
  reset?(target: Task | null, request: CapabilityRequest): Record<string, string>;
  prepare(task: Task, vision?: import('../reading-images').ImageVision, traceId?: string | null): Promise<{ task: Task; context?: CapabilityContext }>;
  /** Rebuild prepared context from the durable source after yielding the model lane. */
  restoreContext?(task: Task): CapabilityContext;
  deliver(task: Task, result: string, host: CapabilityHost): CapabilityDelivery;
  steps(task: Task, checks: { id: string; ok: boolean; detail: string; attempt: number }[]): CapabilityStep[];
  view?(task: Task): CapabilityBoardView;
  discussion?(task: Task, says: CapabilitySay[]): CapabilitySay[];
  checkLabel?(task: Task, event: { checkId: string; ok: boolean; detail: string }): string;
  notice?(text: string): boolean;
  check?(task: Task, kind: string, check?: string): { ok: boolean; detail: string } | null;
  fail?(task: Task, reason: string): void;
  memoryRevised?(note: LongNote): void;
  start?(task: Task, harness: string): string;
  status?(task: Task): string;
  report?(task: Task): string | null;
}

export function capabilityLanguage(task: Task): string | null {
  const language = task.meta.capabilityLanguage;
  return language === "zh" || language === "en" ? language : null;
}
