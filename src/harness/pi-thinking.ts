import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { RunSpec } from "./types";

/** Only compare observable provider fields. Some APIs use token budgets instead. */
export function checkFixedEffort(decision: RunSpec['policy']['modelDecision'], observed: unknown) {
  if (!decision?.fixed || !decision.expectedEffort || observed === undefined) return;
  if (observed !== decision.expectedEffort) throw Error('Pi request contradicts the fixed reasoning level');
}

/** A payload observation says nothing about provider-side execution. */
export function observedEffort(decision: RunSpec['policy']['modelDecision'], payload: unknown): string {
  if (!payload || typeof payload !== 'object') return 'unobserved';
  const wire=payload as {reasoning?:{effort?:unknown};reasoning_effort?:unknown};
  const nested=wire.reasoning?.effort, flat=wire.reasoning_effort;
  checkFixedEffort(decision,nested);
  checkFixedEffort(decision,flat);
  if(nested!==undefined && flat!==undefined && nested!==flat) return 'conflicting';
  const value=nested ?? flat;
  return typeof value==='string' && ['none','off','minimal','low','medium','high','xhigh','max'].includes(value) ? value : 'unobserved';
}

/** Apply the deployment's Pi thinking preference only to its matching default model. */
export function piThinking(agentDir: string, model: RunSpec["model"], fallback: "off" | "minimal" | "low" | "medium" | "high") {
  if (!agentDir) return fallback;
  try {
    const settings = JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf8"));
    if (model && (settings.defaultModel !== model.id || (model.provider && settings.defaultProvider !== model.provider))) return fallback;
    const level: unknown = settings.defaultThinkingLevel;
    if (level === "off" || level === "minimal" || level === "low" || level === "medium" || level === "high" || level === "xhigh" || level === "max") return level;
  } catch {
    // Missing or invalid optional Pi settings leave the existing effort policy in effect.
  }
  return fallback;
}
