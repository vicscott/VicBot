/**
 * The shared receipt a plugin returns after one bounded call.
 *
 * A status is a claim about the call, not proof of it. The parser is deliberately closed and
 * semantic: unknown fields, wrong types, duplicate check ids and a status that contradicts the
 * receipt (a "success" with a failed check or with missing input) are rejected as a whole. A
 * caller may show a rejected receipt as a failure, but must never promote it to success.
 */
export const PLUGIN_RESULT_STATUSES = ["success", "partial", "failed", "needs_input"] as const;
export type PluginResultStatus = (typeof PLUGIN_RESULT_STATUSES)[number];

export interface PluginCheck {
  id: string;
  ok: boolean;
  detail: string;
}

export interface PluginResult {
  status: PluginResultStatus;
  artifacts: string[];
  evidence: string[];
  checks: PluginCheck[];
  missingInputs: string[];
  warnings: string[];
}

const STATUSES = new Set<string>(PLUGIN_RESULT_STATUSES);
const RESULT_KEYS = ["status", "artifacts", "evidence", "checks", "missingInputs", "warnings"] as const;
const CHECK_KEYS = ["id", "ok", "detail"] as const;
const MAX_LIST = 100;
const MAX_CHECKS = 32;
const MAX_TEXT = 2_000;
const MAX_ID = 200;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function exactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  if (Object.getOwnPropertySymbols(value).length) return false;
  const actual = Object.getOwnPropertyNames(value);
  return actual.length === keys.length && keys.every((key) => Object.prototype.hasOwnProperty.call(value, key));
}

function text(value: unknown, max: number): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed && trimmed.length <= max ? trimmed : null;
}

function list(value: unknown, max: number): string[] | null {
  if (!Array.isArray(value) || value.length > max) return null;
  const out: string[] = [];
  for (const item of value) {
    const parsed = text(item, MAX_TEXT);
    if (parsed === null) return null;
    out.push(parsed);
  }
  return out;
}

function checks(value: unknown): PluginCheck[] | null {
  if (!Array.isArray(value) || value.length > MAX_CHECKS) return null;
  const out: PluginCheck[] = [];
  const ids = new Set<string>();
  for (const item of value) {
    if (!isRecord(item) || !exactKeys(item, CHECK_KEYS)) return null;
    const id = text(item.id, MAX_ID);
    if (id === null || ids.has(id)) return null;
    if (typeof item.ok !== "boolean") return null;
    const detail = text(item.detail, MAX_TEXT);
    if (detail === null) return null;
    ids.add(id);
    out.push({ id, ok: item.ok, detail });
  }
  return out;
}

function parseJson(value: string): unknown {
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return undefined;
  }
}

/**
 * Validate and canonicalise one plugin receipt.
 *
 * The returned arrays are trimmed copies. A string is accepted only when it is the JSON encoding of
 * one receipt, so a caller can pass either a decoded object or the plugin's raw stdout.
 */
function parsePluginResultValue(raw: unknown): PluginResult | null {
  const value = typeof raw === "string" ? parseJson(raw) : raw;
  if (!isRecord(value) || !exactKeys(value, RESULT_KEYS)) return null;

  const status = text(value.status, 40);
  if (status === null || !STATUSES.has(status)) return null;
  const artifacts = list(value.artifacts, MAX_LIST);
  const evidence = list(value.evidence, MAX_LIST);
  const parsedChecks = checks(value.checks);
  const missingInputs = list(value.missingInputs, MAX_LIST);
  const warnings = list(value.warnings, MAX_LIST);
  if (!artifacts || !evidence || !parsedChecks || !missingInputs || !warnings) return null;

  const failed = parsedChecks.filter((check) => !check.ok);
  const hasProof = artifacts.length > 0 || evidence.length > 0 || parsedChecks.length > 0;

  switch (status as PluginResultStatus) {
    case "success":
      // A success must be backed by independent evidence and must not carry a failed check, a
      // missing input or an empty receipt. An empty claim is the forged-success case.
      if (!evidence.length || failed.length || missingInputs.length || !hasProof) return null;
      break;
    case "partial":
      // "Partial" needs a reason to be partial: a failed check or a warning.
      if (missingInputs.length || !hasProof || (!failed.length && !warnings.length)) return null;
      break;
    case "failed":
      // Missing input is its own status. An all-green check list with no warning cannot also be a
      // failure; that contradiction is usually a caller reporting the wrong field.
      if (missingInputs.length || (parsedChecks.length > 0 && !failed.length && !warnings.length)) return null;
      break;
    case "needs_input":
      // The missing inputs are the status. Without one, this is an unactionable "failure" in disguise.
      if (!missingInputs.length) return null;
      break;
  }

  return {
    status: status as PluginResultStatus,
    artifacts,
    evidence,
    checks: parsedChecks,
    missingInputs,
    warnings,
  };
}

export function parsePluginResult(raw: unknown): PluginResult | null {
  try {
    return parsePluginResultValue(raw);
  } catch {
    return null;
  }
}
