import type { Check, Contract, Effort, Route } from "../types";

const FILE = /(?:^|[\s`'"(])((?:\.{0,2}\/)?[\w.-]+(?:\/[\w.-]+)*\.[a-z0-9]{1,6})(?=$|[\s`'"),:;])/gi;
const WRITE_VERB = /\b(write|create|add|save|generate|produce|fix|update|edit|change|implement|refactor)\b|(写|创建|生成|保存|修改|修复|实现)/i;

/**
 * The automatic contract: named output files for build work, and an independent review for
 * standard and deep efforts. The quick path adds no extra model call.
 */
export function propose(goal: string, route: Route | null, effort: Effort): Contract {
  const artifacts: string[] = [];
  if (route === "build" && WRITE_VERB.test(goal)) {
    for (const m of goal.matchAll(FILE)) {
      const p = m[1]!;
      if (/^\d+\.\d+/.test(p) || /^(e\.g|i\.e|etc)\./i.test(p) || p.includes("://")) continue;
      if (!artifacts.includes(p)) artifacts.push(p);
      if (artifacts.length >= 8) break;
    }
  }
  const acceptance: Check[] = effort === "quick" ? [] : [{ id: "review", kind: "judge", rubric: "Use the Host's existing delivery criteria. Check format, required fields, outputs and explicit constraints first. Flag obvious factual conflicts noticed in passing. Do not redo calculations, investigate claims or judge the conclusions. Do not add style requirements." }];
  return { acceptance, constraints: [], artifacts };
}

function str(v: unknown, field: string, max = 500): string {
  if (typeof v !== "string" || !v.trim()) throw new Error(`${field} must be a non-empty string`);
  if (v.length > max) throw new Error(`${field} is longer than ${max} characters`);
  return v.trim();
}

/**
 * The same contract with more declared deliverable paths. A handoff or a planned part can prove a
 * file exists without changing the checks the contract already requires; the union is what the parent
 * shows as its delivery and what the next review reads. Returns the same object when nothing is new.
 */
export function withArtifacts(contract: Contract, paths: readonly string[]): Contract {
  const artifacts = [...new Set([...contract.artifacts, ...paths.filter((path) => path.trim())])];
  return artifacts.length === contract.artifacts.length ? contract : { ...contract, artifacts };
}

/** Validates a contract edited by a person or proposed by a run. */
export function validateContract(raw: unknown): Contract {
  if (!raw || typeof raw !== "object") throw new Error("contract must be an object");
  const c = raw as Record<string, unknown>;
  const ids = new Set<string>();
  const acceptance = ((c.acceptance as unknown[] | undefined) ?? []).map((x, i): Check => {
    const k = x as Record<string, unknown>;
    const id = str(k.id ?? `c${i + 1}`, "check id", 40);
    if (ids.has(id)) throw new Error(`duplicate check id ${id}`);
    ids.add(id);
    const timeoutSec = typeof k.timeoutSec === "number" ? Math.min(900, Math.max(1, k.timeoutSec)) : undefined;
    const expectExit = (() => {
      if (k.expectExit === undefined) return undefined;
      if (typeof k.expectExit !== "number" || !Number.isInteger(k.expectExit) || k.expectExit < 0 || k.expectExit > 255)
        throw new Error(`${id}.expectExit must be an integer between 0 and 255`);
      return k.expectExit;
    })();
    const hash = (field: string) => {
      if (k.sha256 === undefined) return undefined;
      if (typeof k.sha256 !== "string" || !/^[a-f0-9]{64}$/i.test(k.sha256)) throw new Error(`${id}.${field} must be a 64-character SHA-256 hex digest`);
      return k.sha256.toLowerCase();
    };
    const readonly = (() => {
      if (k.readonly === undefined) return undefined;
      if (typeof k.readonly !== "boolean") throw new Error(`${id}.readonly must be true or false`);
      return k.readonly;
    })();
    switch (k.kind) {
      case "cmd":
      case "test":
        return { id, kind: k.kind, cmd: str(k.cmd, `${id}.cmd`), timeoutSec, ...(expectExit !== undefined ? { expectExit } : {}), ...(readonly ? { readonly } : {}) };
      case "file":
        return { id, kind: "file", path: str(k.path, `${id}.path`, 300), contains: typeof k.contains === "string" && k.contains ? k.contains.slice(0, 300) : undefined, ...(hash("sha256") ? { sha256: hash("sha256") } : {}) };
      case "artifact": {
        const minBytes = k.minBytes;
        if (minBytes !== undefined && (typeof minBytes !== "number" || !Number.isInteger(minBytes) || minBytes < 0)) throw new Error(`${id}.minBytes must be a non-negative integer`);
        return { id, kind: "artifact", path: str(k.path, `${id}.path`, 300), ...(minBytes !== undefined ? { minBytes } : {}), ...(hash("sha256") ? { sha256: hash("sha256") } : {}) };
      }
      case "table": {
        const path = str(k.path, `${id}.path`, 300);
        const expectedRows = k.rows;
        if (expectedRows !== undefined && (typeof expectedRows !== "number" || !Number.isInteger(expectedRows) || expectedRows < 0)) throw new Error(`${id}.rows must be a non-negative integer`);
        let unique: Record<string, number> | undefined;
        if (k.unique !== undefined) {
          if (!k.unique || typeof k.unique !== "object" || Array.isArray(k.unique)) throw new Error(`${id}.unique must be an object mapping column names to counts`);
          const entries = Object.entries(k.unique as Record<string, unknown>);
          if (entries.length > 12) throw new Error(`${id}.unique: at most 12 columns`);
          unique = {};
          for (const [column, count] of entries) {
            if (!column.trim() || column.length > 100) throw new Error(`${id}.unique has an invalid column name`);
            if (typeof count !== "number" || !Number.isInteger(count) || count < 0) throw new Error(`${id}.unique.${column} must be a non-negative integer`);
            unique[column] = count;
          }
        }
        let required: string[] | undefined;
        if (k.required !== undefined) {
          if (!Array.isArray(k.required) || k.required.length > 20) throw new Error(`${id}.required must be a list of at most 20 column names`);
          required = k.required.map((name, index) => str(name, `${id}.required[${index}]`, 100));
        }
        const delimiter = k.delimiter === undefined ? undefined : k.delimiter === "tab" ? "tab" : str(k.delimiter, `${id}.delimiter`, 1);
        return { id, kind: "table", path, ...(expectedRows !== undefined ? { rows: expectedRows } : {}), ...(unique ? { unique } : {}), ...(required ? { required } : {}), ...(delimiter ? { delimiter } : {}) };
      }
      case "citations": {
        const raw = k.minCoverage;
        const min = raw === undefined ? 0.8 : raw;
        if (typeof min !== "number" || !Number.isFinite(min) || min < 0 || min > 1) throw new Error(`${id}.minCoverage must be a number between 0 and 1`);
        if (k.allowEmpty !== undefined && typeof k.allowEmpty !== "boolean") throw new Error(`${id}.allowEmpty must be true or false`);
        return { id, kind: "citations", minCoverage: min, ...(k.allowEmpty === true ? { allowEmpty: true } : {}) };
      }
      case "retrieval": {
        const raw = k.minCoverage;
        const min = raw === undefined ? 0.8 : raw;
        if (typeof min !== "number" || !Number.isFinite(min) || min < 0 || min > 1) throw new Error(`${id}.minCoverage must be a number between 0 and 1`);
        const rawMax = k.maxPages;
        const maxPages = rawMax === undefined ? 8 : rawMax;
        if (typeof maxPages !== "number" || !Number.isInteger(maxPages) || maxPages < 1 || maxPages > 12) throw new Error(`${id}.maxPages must be an integer between 1 and 12`);
        return { id, kind: "retrieval", minCoverage: min, maxPages };
      }
      case "support": {
        const rawMin = k.minSupport;
        const min = rawMin === undefined ? 0.6 : rawMin;
        if (typeof min !== "number" || !Number.isFinite(min) || min < 0 || min > 1) throw new Error(`${id}.minSupport must be a number between 0 and 1`);
        const rawClaims = k.maxClaims;
        const maxClaims = rawClaims === undefined ? 6 : rawClaims;
        if (typeof maxClaims !== "number" || !Number.isInteger(maxClaims) || maxClaims < 1 || maxClaims > 12) throw new Error(`${id}.maxClaims must be an integer between 1 and 12`);
        const rawPages = k.maxPages;
        const maxPages = rawPages === undefined ? 8 : rawPages;
        if (typeof maxPages !== "number" || !Number.isInteger(maxPages) || maxPages < 1 || maxPages > 12) throw new Error(`${id}.maxPages must be an integer between 1 and 12`);
        if (k.allowEmpty !== undefined && typeof k.allowEmpty !== "boolean") throw new Error(`${id}.allowEmpty must be true or false`);
        return { id, kind: "support", minSupport: min, maxClaims, maxPages, ...(k.allowEmpty === true ? { allowEmpty: true } : {}) };
      }
      case "judge":
        if (k.citationSupport !== undefined && typeof k.citationSupport !== 'boolean') throw Error(`${id}.citationSupport must be a boolean`);
        return { id, kind: "judge", rubric: str(k.rubric, `${id}.rubric`, 1000), ...(k.citationSupport === true ? {citationSupport:true} : {}) };
      case "article-understanding":
        return { id, kind: "article-understanding" };
      case "article-brief":
        return { id, kind: "article-brief" };
      case "capability":
        return { id, kind: "capability", capability: str(k.capability, `${id}.capability`, 80), check: str(k.check, `${id}.check`, 80) };
      case "human":
        return { id, kind: "human", ask: str(k.ask, `${id}.ask`, 500) };
      default:
        throw new Error(`${id}: unknown check kind ${String(k.kind)}`);
    }
  });
  if (acceptance.length > 12) throw new Error("at most 12 checks");
  const list = (v: unknown, field: string, max: number) => {
    if (v === undefined) return [];
    if (!Array.isArray(v)) throw new Error(`${field} must be a list`);
    if (v.length > max) throw new Error(`${field}: at most ${max} entries`);
    return v.map((x, i) => str(x, `${field}[${i}]`, 300));
  };
  return { acceptance, constraints: list(c.constraints, "constraints", 20), artifacts: list(c.artifacts, "artifacts", 20) };
}
