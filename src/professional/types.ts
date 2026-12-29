/**
 * Shared shapes for the opt-in professional plugins.
 *
 * These plugins live outside the model-facing capability catalogue: they run deterministic local
 * tools on files the person explicitly names. The result shape is deliberately close to a plugin
 * receipt so the host can attach its own result validator later without the domain modules knowing
 * about it.
 */

export const PROFESSIONAL_PLUGIN_IDS = ["latex", "conference", "documents"] as const;

export type ProfessionalPluginId = (typeof PROFESSIONAL_PLUGIN_IDS)[number];

export type ProfessionalPluginClass = "tool" | "scheduler";

export interface ProfessionalStatus {
  installed: boolean;
  configured: boolean;
  connected: boolean;
  missing: string[];
  problem: string | null;
}

export interface ProfessionalAction {
  id: string;
  title: string;
  usage: string;
  readOnly: boolean;
  note?: string;
}

export interface ProfessionalCheck {
  id: string;
  ok: boolean;
  detail: string;
}

/** A bounded, serialisable result. Files are named in `artifacts`; nothing is written implicitly. */
export interface ProfessionalResult {
  plugin: ProfessionalPluginId;
  action: string;
  ok: boolean;
  text: string;
  data: unknown;
  artifacts: string[];
  warnings: string[];
  checks: ProfessionalCheck[];
}

export interface ProfessionalRunOptions {
  /** Base for a relative project path. The CLI passes its own working directory. */
  cwd?: string;
  /** Stable clock for plan timestamps, calendar stamps and tests. */
  now?: () => number;
}

export interface ProfessionalPluginView {
  id: ProfessionalPluginId;
  name: string;
  summary: string;
  classes: ProfessionalPluginClass[];
  keywords: string[];
  status: ProfessionalStatus;
  actions: ProfessionalAction[];
}

export interface ProfessionalPlugin {
  id: ProfessionalPluginId;
  name: string;
  summary: string;
  classes: ProfessionalPluginClass[];
  keywords: string[];
  actions: ProfessionalAction[];
  status(): ProfessionalStatus;
  run(actionId: string, args: string[], options?: ProfessionalRunOptions): Promise<ProfessionalResult>;
}

export function isProfessionalPluginId(value: string): value is ProfessionalPluginId {
  return (PROFESSIONAL_PLUGIN_IDS as readonly string[]).includes(value);
}
