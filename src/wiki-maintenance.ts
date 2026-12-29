import { sourceRefForgotten, wikiForgotten } from './governance/tombstones';
import { grantForTask } from "./context/scope";
import { flag } from "./flags";
import { proposeWikiMaintenance, type WikiMaintenanceInfo } from "./knowledge/proposals";
import { db } from "./store";
import { listPages, pageId, slugFor, reportBindingFromBody, type Suggestion, type WikiPage, type WikiSource } from "./wiki";
import { reportUpdateForPage, type WikiReportUpdate } from "./wiki-triggers";
import { checkWikiPage, type WikiPageCheck, type WikiPageStatus, type WikiSourceCheck } from "./wiki-sources";

/**
 * Automatic wiki maintenance, without automatic publication.
 *
 * A page is a dated reading of its sources. When a source moves, the page is not rewritten: the pass
 * describes what changed and files one reviewable update suggestion. A missing or forgotten source is
 * a conflict instead — refreshing a version cannot repair a claim whose evidence is gone — so the pass
 * reports it and leaves the decision to a person.
 *
 * The pass is bounded (pages scanned and suggestions filed), permission-filtered by the task's grant,
 * and idempotent: a repeated scan with the same page and source versions finds the same proposal. It
 * never calls `writePage`; only `reviewProposal` publishes a suggestion.
 */

export interface WikiMaintenanceOptions {
  /** The task whose grant authorizes this pass. Maintenance is not a privilege that bypasses a grant. */
  taskId: string;
  /** Pages to inspect, 1 to 100. */
  limit?: number;
  afterPage?: string;
  /** Seek by immutable report id so busy projects cannot starve older reports. */
  beforeReport?: number;
  /** New or refreshed suggestions to prepare, 1 to 20. */
  maxSuggestions?: number;
  now?: number;
}

export type WikiMaintenanceSuggestion = "created" | "duplicate" | "refreshed";

export interface WikiMaintenancePageResult {
  pageId: string;
  title: string;
  version: number;
  status: WikiPageStatus;
  edited: boolean;
  partial: boolean;
  reasons: string[];
  sources: WikiSourceCheck[];
  proposalId: string | null;
  suggestion: WikiMaintenanceSuggestion | null;
}

export interface WikiMaintenanceReport {
  ok: boolean;
  reason: string | null;
  scanned: number;
  current: number;
  stale: number;
  conflicts: number;
  proposed: number;
  duplicates: number;
  refreshed: number;
  skipped: number;
  outOfScope: number;
  remaining: number;
  /** Present so a caller can assert that maintenance did not publish anything. */
  published: 0;
  pages: WikiMaintenancePageResult[];
  nextBeforeReport?: number;
}

function clamp(value: number | undefined, fallback: number, min: number, max: number): number {
  const number = Number.isFinite(value) ? Math.trunc(value as number) : fallback;
  return Math.max(min, Math.min(max, number));
}

function refused(reason: string): WikiMaintenanceReport {
  return {
    ok: false,
    reason,
    scanned: 0,
    current: 0,
    stale: 0,
    conflicts: 0,
    proposed: 0,
    duplicates: 0,
    refreshed: 0,
    skipped: 0,
    outOfScope: 0,
    remaining: 0,
    published: 0,
    pages: [],
  };
}

/** A page whose body changes only by having its cited source versions re-read. */
function sourceRefreshSuggestion(page: WikiPage, check: WikiPageCheck): Suggestion | null {
  const sources: WikiSource[] = [];
  for (const source of page.sources) {
    const state = check.sources.find((entry) => entry.kind === source.kind && entry.id === source.id);
    if (!state) return null;
    if (state.state === "current") {
      sources.push(source);
      continue;
    }
    if (!state.currentVersion) return null;
    sources.push({ ...source, version: state.currentVersion });
  }
  return {
    kind: page.kind,
    title: page.title,
    body: page.body,
    scope: page.scope,
    project: page.project,
    sources,
    expectedVersion: page.version,
  };
}

function maintenanceInfo(page: WikiPage, check: WikiPageCheck, update: WikiReportUpdate | null): WikiMaintenanceInfo {
  return {
    reason: update ? "report-advanced" : "source-advanced",
    pageId: page.id,
    pageVersion: page.version,
    sources: check.sources.map((source) => ({
      kind: source.kind,
      id: source.id,
      citedVersion: source.citedVersion,
      currentVersion: source.currentVersion,
      state: source.state,
    })),
    ...(update ? { reportTaskId: update.binding.taskId, reportThreadId: update.binding.threadId } : {}),
  };
}

/**
 * Run one bounded maintenance pass.
 *
 * `ok: false` means the pass was refused (no task, no knowledge grant, or `wiki.write` off). A page
 * outside the task's grant is counted as `outOfScope` and is not read into a result or a proposal.
 */
export function runWikiMaintenance(options: WikiMaintenanceOptions): WikiMaintenanceReport {
  const task = db().task(options.taskId);
  if (!task) return refused("no such task");
  const grant = grantForTask(task);
  if (!grant.knowledge || task.meta.knowledgeMaintenance !== '1' || task.meta.actorScope !== 'full' || !task.meta.project?.trim() || task.meta.mergedInto || !['done','working'].includes(task.status)) return refused('this task may not read or write organized knowledge');
  if (!flag("wiki.write")) return refused("wiki.write is off");

  const limit = clamp(options.limit, 20, 1, 100);
  const maxSuggestions = clamp(options.maxSuggestions, 5, 1, 20);
  const now = options.now ?? Date.now();
  const allPages = listPages();
  const inScope = allPages
    .filter((page) => page.scope === `proj:${task.meta.project}` && grant.scopes.includes(page.scope))
    .sort((a, b) => a.id.localeCompare(b.id));
  const start = options.afterPage ? Math.max(0,inScope.findIndex(page=>page.id.localeCompare(options.afterPage!)>0)) : 0;
  const scannedPages = inScope.slice(start, start + limit);
  const report: WikiMaintenanceReport = {
    ok: true,
    reason: null,
    scanned: scannedPages.length,
    current: 0,
    stale: 0,
    conflicts: 0,
    proposed: 0,
    duplicates: 0,
    refreshed: 0,
    skipped: 0,
    outOfScope: allPages.length - inScope.length,
    remaining: inScope.length - start - scannedPages.length,
    published: 0,
    pages: [],
  };

  for (const page of scannedPages) {
    const check = checkWikiPage(page);
    const reasons = [...check.conflicts, ...check.stale];
    let status = check.status;
    let update: WikiReportUpdate | null = null;

    if (status === "stale") {
      const binding = reportBindingFromBody(page.body);
      const reportTask = binding ? db().task(binding.taskId) : null;
      if (reportTask && page.sources.some(s=>s.kind==='task' && s.id===reportTask.id) && `proj:${reportTask.meta.project}`===page.scope) {
        const fromReport = reportUpdateForPage(reportTask, page);
        if (fromReport.conflict) {
          status = "conflict";
          reasons.push(fromReport.conflict);
        } else if (fromReport.update) {
          update = fromReport.update;
        }
      }
    }

    const result: WikiMaintenancePageResult = {
      pageId: page.id,
      title: page.title,
      version: page.version,
      status,
      edited: page.edited,
      partial: page.partial,
      reasons,
      sources: check.sources,
      proposalId: null,
      suggestion: null,
    };

    if (status === "current") {
      report.current += 1;
      report.pages.push(result);
      continue;
    }
    if (status === "conflict") {
      report.conflicts += 1;
      report.pages.push(result);
      continue;
    }

    report.stale += 1;
    if (report.proposed + report.refreshed >= maxSuggestions) {
      report.skipped += 1;
      result.reasons.push("proposal limit reached");
      report.pages.push(result);
      continue;
    }
    // A changed report needs a checked replacement. A version bump alone could bless a withdrawn claim.
    const suggestion = update?.suggestion ?? (reportBindingFromBody(page.body) ? null : sourceRefreshSuggestion(page, check));
    if (!suggestion) {
      report.skipped += 1;
      result.reasons.push("no reviewed update can be built from the current record");
      report.pages.push(result);
      continue;
    }
    try {
      const filed = proposeWikiMaintenance({
        suggestion,
        maintenance: maintenanceInfo(page, check, update),
        taskId: task.id,
        attemptId: "wiki-maintenance",
        now,
      });
      result.proposalId = filed.proposal.id;
      result.suggestion = filed.created ? "created" : filed.refreshed ? "refreshed" : "duplicate";
      if (filed.created) report.proposed += 1;
      else if (filed.refreshed) report.refreshed += 1;
      else report.duplicates += 1;
    } catch (error) {
      report.skipped += 1;
      result.reasons.push(error instanceof Error ? error.message : String(error));
    }
    report.pages.push(result);
  }
  if (report.proposed + report.refreshed >= maxSuggestions) {
    report.nextBeforeReport = options.beforeReport;
    return report;
  }
  // Only the explicitly authorized project's root reports can seed a new topic. Fetch ids first.
  const project = task.meta.project;
  const rows = db().db.query(`SELECT r.id, r.task_id FROM thread r JOIN tasks t ON t.id=r.task_id
    WHERE r.kind='report' AND r.author='host' AND r.delivery='sent' AND r.id < ?
      AND t.status='done' AND json_extract(t.data,'$.meta.project')=?
      AND json_extract(t.data,'$.parentId') IS NULL
      AND r.id=(SELECT MAX(id) FROM thread WHERE task_id=t.id AND kind='report' AND author='host' AND delivery='sent')
    ORDER BY r.id DESC LIMIT ?`).all(options.beforeReport ?? Number.MAX_SAFE_INTEGER, project, limit + 1) as { id:number; task_id:string }[];
  const occupied = new Set(allPages.map(page => page.id));
  for (const row of rows.slice(0, limit)) {
    report.nextBeforeReport = row.id;
    const source = db().task(row.task_id);
    if (!source || source.meta.project !== project || source.meta.actorScope !== 'full' || source.rootId !== source.id) continue;
    const title = (source.title || source.goal).trim().slice(0, 80);
    const id = pageId('topics', slugFor(title, project));
    if (occupied.has(id) || wikiForgotten(id) || sourceRefForgotten('task',source.id)) continue;
    const { update } = reportUpdateForPage(source, null);
    if (!update || update.reportThreadId !== row.id) continue;
    const version = String(source.updatedAt);
    try {
      const filed = proposeWikiMaintenance({taskId:task.id, now, suggestion:update.suggestion, maintenance:{
        reason:'report-advanced', pageId:id, pageVersion:0, reportTaskId:source.id, reportThreadId:row.id,
        sources:[{kind:'task',id:source.id,citedVersion:version,currentVersion:version,state:'current'}],
      }});
      occupied.add(id);
      if (filed.created) report.proposed++;
      else if (filed.refreshed) report.refreshed++;
      else report.duplicates++;
    } catch { report.skipped++; }
    if (report.proposed + report.refreshed >= maxSuggestions) return report;
  }
  if (rows.length <= limit) delete report.nextBeforeReport;
  return report;
}
