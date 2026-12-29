import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { RunSpec } from "./types";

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
