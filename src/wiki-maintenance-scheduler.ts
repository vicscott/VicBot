import { db } from './store';
import { flag } from './flags';
import { runWikiMaintenance } from './wiki-maintenance';
import { grantForTask } from './context/scope';
import { pageById } from './wiki';
import { checkWikiPage } from './wiki-sources';
import { foregroundBusy } from './wake/background';

interface ScanState {
  lastProject: string;
  cursors: Map<string,string>;
  reports: Map<string,number>;
  conflicts: Map<string,string>;
}
const states = new WeakMap<object,ScanState>();
function state() {
  const store = db();
  let data = states.get(store);
  if (!data) {
    data = {lastProject:'',cursors:new Map(),reports:new Map(),conflicts:new Map()};
    states.set(store,data);
  }
  return data;
}

/** Only explicit full-scope Wiki organization tasks establish a project for periodic review. */
export function wikiMaintenanceTick() {
  if (process.env.VICBOT_WIKI_AUTO_MAINTENANCE !== '1' || !flag('wiki.write')) return null;
  if (foregroundBusy()) return null;
  const scan = state();
  const task = db().db.query(`WITH eligible AS (
    SELECT id, updated_at, json_extract(data,'$.meta.project') AS project FROM tasks
    WHERE status IN ('working','done') AND json_extract(data,'$.meta.knowledgeMaintenance')='1'
      AND json_extract(data,'$.meta.actorScope')='full' AND json_extract(data,'$.meta.mergedInto') IS NULL
  ) SELECT id,project FROM eligible WHERE project<>'' ORDER BY project<=?, project, updated_at DESC, id LIMIT 1`)
    .get(scan.lastProject) as {id:string;project:string}|null;
  if (!task) return null;
  scan.lastProject = task.project;
  const report = runWikiMaintenance({taskId:task.id,afterPage:scan.cursors.get(task.project),beforeReport:scan.reports.get(task.project),limit:20,maxSuggestions:5});
  if (!report.ok) return report;
  if (report.nextBeforeReport) scan.reports.set(task.project,report.nextBeforeReport);
  else scan.reports.delete(task.project);
  const last = report.pages.at(-1);
  if (report.remaining && last) scan.cursors.set(task.project,last.pageId);
  else scan.cursors.delete(task.project);
  for (const page of report.pages) {
    if (page.status === 'conflict') scan.conflicts.set(page.pageId,task.id);
    else scan.conflicts.delete(page.pageId);
  }
  return report;
}

/** Re-check live authorization and source state. Never cache a page body or a source excerpt. */
export function wikiMaintenanceConflicts() {
  const conflicts: {title:string;scope:string;reasons:string[]}[] = [];
  if (process.env.VICBOT_WIKI_AUTO_MAINTENANCE !== '1' || !flag('wiki.write')) return conflicts;
  for (const [pageId,taskId] of state().conflicts) {
    const task = db().task(taskId);
    if (!task || !['done','working'].includes(task.status) || task.meta.knowledgeMaintenance!=='1' ||
        task.meta.actorScope!=='full' || task.meta.mergedInto) continue;
    const grant = grantForTask(task);
    const page = pageById(pageId);
    if (!page || !grant.knowledge || !grant.scopes.includes(page.scope) || page.scope!==`proj:${task.meta.project}`) continue;
    const check = checkWikiPage(page);
    if (check.status==='current') continue;
    conflicts.push({title:page.title,scope:page.scope,reasons:check.conflicts.length ? check.conflicts : ['The delivered report conflicts with the record.']});
    if (conflicts.length>=50) break;
  }
  return conflicts;
}

export function startWikiMaintenance() {
  if (process.env.VICBOT_WIKI_AUTO_MAINTENANCE !== '1') return () => {};
  const tick = () => {
    try { wikiMaintenanceTick(); }
    catch { console.warn('VicBot: Wiki maintenance skipped a cycle.'); }
  };
  const first = setTimeout(tick,10_000);
  const timer = setInterval(tick,60_000);
  return () => { clearTimeout(first); clearInterval(timer); };
}
