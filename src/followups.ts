import { researchBasis, basisVersion, considerEvidence, type Basis } from "./engine/self-check";
import { lookupPapers } from "./lookup";
import { createHash } from "node:crypto";
import { db } from "./store";
import { listProposals } from "./knowledge/proposals";
import { watchChange } from "./watch";
import { FINAL, type Task } from "./types";
import { externalChannelActor } from "./semantics/intake";

export type Level = "off" | "low" | "standard" | "high";
export interface Preferences {
  level: Level;
  project: string;
  quietFrom: number;
  quietTo: number;
  lookupMinutes: number;
  dailyLimit: number;
  snoozeUntil: number;
  egoFallback: boolean;
  researchTask: string;
  suggestResearch: boolean;
  publicQuery: string;
}
const defaults: Preferences = {
  level: "off",
  project: "",
  quietFrom: 22,
  quietTo: 8,
  lookupMinutes: 1440,
  dailyLimit: 0,
  snoozeUntil: 0,
  egoFallback: false,
  researchTask: "",
  suggestResearch: false,
  publicQuery: "",
};
const hour = 3600000;
const schema = new WeakSet<object>();
function handle() {
  const sql = db().db;
  if (!schema.has(sql)) {
    sql.exec(`CREATE TABLE IF NOT EXISTS followup_settings (id INTEGER PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS followup_deadlines (task TEXT PRIMARY KEY, due INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS followup_delivery (key TEXT PRIMARY KEY, ts INTEGER NOT NULL, task TEXT NOT NULL, row_id INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS followup_advice(version TEXT PRIMARY KEY, policy TEXT NOT NULL, text TEXT, refs TEXT);
      CREATE TABLE IF NOT EXISTS followup_lookup(day TEXT PRIMARY KEY, policy TEXT NOT NULL, brief TEXT);
      CREATE INDEX IF NOT EXISTS followup_ts ON followup_delivery(ts)`);
    schema.add(sql);
  }
  return sql;
}
export function preferences(): Preferences {
  const row = handle().query("SELECT data FROM followup_settings WHERE id=1").get() as { data: string } | null;
  return row ? { ...defaults, ...JSON.parse(row.data) } : { ...defaults };
}
function eligible(t: Task | null, p: Preferences): t is Task {
  return (
    !!t &&
    !t.parentId &&
    !t.meta.mergedInto &&
    !t.meta.articleReading &&
    !t.meta.readingOwner &&
    t.status !== "cancelled" &&
    (t.meta.actorScope === "full" || !!t.meta.watch || !!t.meta.alarm) &&
    !externalChannelActor({ device: t.meta.actorDevice ?? "local", scope: "full" }) &&
    (!p.project || p.project === t.meta.project)
  );
}
export function updatePreferences(input: Record<string, unknown>, device: string, now = Date.now()) {
  const p = preferences();
  for (const key of Object.keys(input))
    if (!Object.hasOwn(defaults, key) && !["task", "due"].includes(key)) throw Error(`Unknown setting ${key}`);
  const { task, due, ...patch } = input;
  const next = { ...p, ...patch };
  if (
    !["off", "low", "standard", "high"].includes(next.level) ||
    typeof next.project !== "string" ||
    next.project.length > 128 ||
    ![next.quietFrom, next.quietTo].every((h) => Number.isInteger(h) && h >= 0 && h < 24) ||
    typeof next.suggestResearch !== "boolean" ||
    typeof next.egoFallback !== "boolean" ||
    !Number.isSafeInteger(next.snoozeUntil) ||
    next.snoozeUntil < 0 ||
    !Number.isSafeInteger(next.dailyLimit) ||
    next.dailyLimit < 0 ||
    !Number.isSafeInteger(next.lookupMinutes) ||
    next.lookupMinutes < 1
  )
    throw Error("Invalid follow-up settings");
  next.project = next.project.trim();
  if (
    typeof next.publicQuery !== "string" ||
    typeof next.researchTask !== "string" ||
    next.publicQuery.length > 300 ||
    next.researchTask.length > 100
  )
    throw Error("Invalid research settings");
  next.publicQuery = next.publicQuery.trim();
  next.researchTask = next.researchTask.trim();
  if (next.project !== p.project && patch.publicQuery === undefined) {
    next.publicQuery = "";
    next.researchTask = "";
  }
  if (
    (patch.publicQuery !== undefined || patch.researchTask !== undefined) &&
    (next.publicQuery || next.researchTask) &&
    !researchTarget(next)
  )
    throw Error("Choose a full-access web task, its project, and a public paper query together");
  const sql = handle();
  sql.transaction(() => {
    if (task !== undefined || due !== undefined) {
      if (typeof task !== "string" || !eligible(db().task(task), next))
        throw Error("Select an accessible root task in the active project");
      if (due === null) sql.query("DELETE FROM followup_deadlines WHERE task=?").run(task);
      else {
        if (typeof due !== "number" || !Number.isSafeInteger(due) || due <= now || due > 8640000000000000)
          throw Error("Set a valid future deadline");
        sql.query("INSERT OR REPLACE INTO followup_deadlines VALUES (?,?)").run(task, due);
      }
    }
    sql.query("INSERT OR REPLACE INTO followup_settings VALUES (1,?)").run(JSON.stringify(next));
    db().ledger({
      taskId: typeof task === "string" ? task : null,
      runId: null,
      action: "followup.settings",
      initiator: "person",
      device,
      detail: { level: next.level, fields: Object.keys(input) },
    });
  })();
  return next;
}
export function followupView() {
  const p = preferences();
  const deadlines = (
    handle().query("SELECT task,due FROM followup_deadlines ORDER BY due").all() as { task: string; due: number }[]
  ).filter((d) => eligible(db().task(d.task), p));
  return { ...p, deadlines };
}
export function egoFallbackAllowed(t: Task) {
  const p = preferences();
  return (
    p.egoFallback &&
    !t.planKey &&
    t.web &&
    t.meta.actorScope === "full" &&
    !t.meta.workspaceOnly &&
    !t.meta.watch &&
    !t.meta.alarm &&
    !t.meta.articleReading &&
    !t.meta.readingSnapshot &&
    !externalChannelActor({ device: t.meta.actorDevice ?? "", scope: "full" }) &&
    (!p.project || p.project === t.meta.project)
  );
}
interface Candidate {
  key: string;
  task: Task;
  text: string;
}
function* pending(p: Preferences, now: number): Generator<Candidate> {
  for (const { task, due } of handle()
    .query("SELECT task,due FROM followup_deadlines WHERE due BETWEEN ? AND ? ORDER BY due")
    .all(now - 24 * hour, now + 24 * hour) as { task: string; due: number }[]) {
    const t = db().task(task);
    if (!eligible(t, p) || FINAL.includes(t.status)) continue;
    const stage = due <= now ? "overdue" : due - now <= 2 * hour ? "soon" : "day";
    yield {
      key: `deadline:${task}:${due}:${stage}`,
      task: t,
      text: `${stage === "overdue" ? "已过截止时间" : "即将截止"}（${new Date(due).toLocaleString()}）。需要调整范围或优先级吗？`,
    };
  }
  const tasks = db()
    .tasks(500)
    .filter((t) => eligible(t, p));
  for (const t of tasks) {
    const age = now - t.updatedAt;
    if (age < 0 || age > 7 * 24 * hour) continue;
    if (["waiting_input", "waiting_approval", "blocked", "failed"].includes(t.status) && age >= hour) {
      if (t.meta.peerWait) continue;
      const note =
        t.status === "waiting_approval"
          ? "仍有操作等待你审批。请查看原审批卡。"
          : t.status === "waiting_input"
            ? "还需要你补充材料或回答问题。要继续吗？"
            : "任务尚未成功。请查看失败原因，再决定是否重试。";
      yield { key: `state:${t.id}:${t.status}:${t.updatedAt}`, task: t, text: note };
    }
  }
  if (p.level === "low") return;
  for (const item of listProposals({ status: "pending", limit: 80 })) {
    if (now - item.createdAt > 7 * 24 * hour) continue;
    const t = db().task(item.taskId);
    if (!eligible(t, p) || t.meta.project !== item.project) continue;
    yield {
      key: `${item.kind}:${item.id}:${item.createdAt}`,
      task: t,
      text:
        item.kind === "wiki"
          ? "有一份 Wiki 更新候选待审核。请核对依据后决定是否发布。"
          : "有一条研究记忆更正建议待审核。请核对原始依据后再接受。",
    };
  }
  for (const w of db().watches()) {
    if (w.status !== "armed" || !w.lastTaskId || !w.lastRunAt || now - w.lastRunAt > 24 * hour) continue;
    const t = db().task(w.lastTaskId);
    if (!eligible(t, p) || t.status !== "done") continue;
    const diff = watchChange(w.id);
    if (diff?.currentTaskId === t.id && diff.newCount)
      yield { key: `watch:${t.id}`, task: t, text: `本次监测比上次多引用了 ${diff.newCount} 个新来源。需要核对变化吗？` };
  }
  if (p.level !== "high") return;
  const target = researchTarget(p);
  if (target) {
    const row = handle()
      .query("SELECT day,brief FROM followup_lookup WHERE policy=? AND brief IS NOT NULL ORDER BY rowid DESC LIMIT 1")
      .get(lookupKey(p)) as { day: string; brief: string } | null;
    if (p.suggestResearch && target.status === "done") {
      const { version } = suggestionContext(target, p);
      const advice = handle().query("SELECT text FROM followup_advice WHERE version=? AND policy=?").get(version, lookupKey(p)) as {
        text: string;
      } | null;
      if (advice?.text) yield { key: `advice:${version}`, task: target, text: advice.text };
    }
    if (!p.suggestResearch && row) yield { key: `papers:${row.day}`, task: target, text: row.brief };
  }
  const active = tasks.filter(
    (t) =>
      !FINAL.includes(t.status) &&
      !t.meta.peerWait &&
      !t.meta.knowledgeMaintenance &&
      t.role !== "chat" &&
      now - t.updatedAt <= 7 * 24 * hour,
  );
  if (active.length && new Date(now).getHours() >= 9) {
    const t = active[0]!;
    const waiting = active.filter((row) => row.status === "waiting_input" || row.status === "waiting_approval").length;
    yield {
      key: `brief:${new Date(now).toDateString()}`,
      task: t,
      text: `今日进度：最近一周活跃的任务中有 ${active.length} 项未完成，其中 ${waiting} 项等你处理。需要先检查这项吗？`,
    };
  }
}
function researchTarget(p: Preferences) {
  if (!p.publicQuery || !p.project || !p.researchTask) return null;
  const t = db().task(p.researchTask);
  return eligible(t, p) &&
    t.web &&
    t.meta.actorScope === "full" &&
    !t.meta.workspaceOnly &&
    !t.meta.readingSnapshot &&
    !t.meta.watch &&
    !t.meta.alarm &&
    t.meta.knowledgeMaintenance !== "1" &&
    t.meta.knowledgeOnly !== "1" &&
    t.meta.semanticKnowledgeOnly !== "1"
    ? t
    : null;
}
function lookupKey(p: Preferences) {
  return createHash("sha256").update(JSON.stringify(p)).digest("hex");
}
function muted(p: Preferences, now: number) {
  const h = new Date(now).getHours();
  return (
    p.level === "off" ||
    now < p.snoozeUntil ||
    (p.quietFrom > p.quietTo ? h >= p.quietFrom || h < p.quietTo : h >= p.quietFrom && h < p.quietTo)
  );
}
/** Claim each scheduled occurrence atomically, including across restart. */
export async function prepareFollowup(
  now = Date.now(),
  lookup: (
    q: string,
  ) => Promise<{ candidates: { title: string; year?: number | null; provider: string; doi?: string | null }[] }> = lookupPapers,
) {
  const p = preferences();
  if (p.level !== "high" || muted(p, now) || !researchTarget(p)) return false;
  const sql = handle(),
    key = lookupKey(p),
    day = `${key}:${Math.floor(now / 60000 / p.lookupMinutes)}`;
  if (!sql.query("INSERT OR IGNORE INTO followup_lookup(day,policy) VALUES (?,?)").run(day, key).changes) return false;
  db().ledger({ taskId: p.researchTask, runId: null, action: "followup.lookup", initiator: "engine", device: null, detail: { day } });
  const result = await lookup(p.publicQuery);
  if (sql !== handle() || lookupKey(preferences()) !== key || !researchTarget(p)) return false;
  const items = result.candidates
    .slice(0, 3)
    .map((c) => `${c.title.slice(0, 160).replace(/[\r\n]/g, " ")} (${c.year ?? "—"}, ${c.provider}) ${c.doi ?? ""}`);
  if (!items.length) return false;
  const brief = "公开题录检索结果（未读全文）\n" + items.join("\n");
  const prior = sql.query("SELECT 1 FROM followup_lookup WHERE policy=? AND brief=? LIMIT 1").get(key, brief);
  if (prior) return false;
  sql.query("UPDATE followup_lookup SET brief=? WHERE day=? AND policy=?").run(brief, day, key);
  return true;
}
function suggestionContext(task: Task, p: Preferences) {
  const items: Basis[] = [{ kind: "research_task", ref: task.id, text: task.goal.slice(0, 900) }];
  if (task.result) items.push({ kind: "previous_report", ref: `report-${task.id}`, text: task.result.slice(0, 1100) });
  const last = handle()
    .query("SELECT brief FROM followup_lookup WHERE policy=? AND brief IS NOT NULL ORDER BY rowid DESC LIMIT 1")
    .get(lookupKey(p)) as { brief: string } | null;
  if (last) items.push({ kind: "metadata", ref: "paper-catalog", text: last.brief });
  items.push(...researchBasis(task, p.publicQuery, false).filter((r) => r.kind !== "message" || r.text !== task.goal));
  return { items, version: basisVersion(task, items) };
}
export async function prepareSuggestion(now = Date.now(), decide = considerEvidence) {
  const p = preferences();
  if (!p.suggestResearch || p.level !== "high" || muted(p, now)) return false;
  const task = researchTarget(p);
  if (!task || task.status !== "done") return false;
  const sql = handle(),
    key = lookupKey(p),
    { items, version } = suggestionContext(task, p);
  if (
    !items.some((r) => !["research_task", "previous_report"].includes(r.kind)) ||
    !sql.query("INSERT OR IGNORE INTO followup_advice(version,policy) VALUES (?,?)").run(version, key).changes
  )
    return false;
  const decision = await decide(task, items, task.goal, "suggest");
  const live = researchTarget(preferences());
  if (
    !decision ||
    sql !== handle() ||
    key !== lookupKey(preferences()) ||
    !live ||
    live.status !== "done" ||
    suggestionContext(live, p).version !== version
  )
    return false;
  const refs = [...new Set(decision.used.map((r) => r.ref))];
  if (
    (!refs.includes(task.id) && !refs.includes(`report-${task.id}`)) ||
    !decision.used.some((r) => !["research_task", "previous_report"].includes(r.kind))
  )
    return false;
  const text = `研究建议 · ${decision.reply.slice(0, 1200)}\n依据 ${refs.join(" · ")}${refs.includes("paper-catalog") ? "\n" + items.find((r) => r.kind === "metadata")!.text : ""}`;
  sql.query("UPDATE followup_advice SET text=?,refs=? WHERE version=?").run(text, JSON.stringify(refs), version);
  db().ledger({
    taskId: task.id,
    runId: null,
    action: "followup.suggestion",
    initiator: "engine",
    device: null,
    detail: { version, refs },
  });
  return true;
}
export function followupTick(now = Date.now()) {
  const p = preferences();
  if (muted(p, now)) return 0;
  const sql = handle();
  return sql
    .transaction(() => {
      const day = new Date(now);
      day.setHours(0, 0, 0, 0);
      const { count } = sql.query("SELECT count(*) count FROM followup_delivery WHERE ts>=?").get(day.getTime()) as { count: number };
      if (p.dailyLimit > 0 && count >= p.dailyLimit) return 0;
      for (const { key, task, text } of pending(p, now)) {
        if (sql.query("SELECT 1 FROM followup_delivery WHERE key=?").get(key)) continue;
        const row = db().addThread({
          author: "host",
          kind: "status",
          text: `#${task.id} · ${text}`,
          taskId: task.id,
          cardId: null,
          pointer: `task:${task.id}`,
          delivery: "sent",
        });
        sql.query("INSERT INTO followup_delivery VALUES (?,?,?,?)").run(key, now, task.id, row.id);
        db().ledger({
          taskId: task.id,
          runId: null,
          action: "followup.sent",
          initiator: "engine",
          device: null,
          detail: { kind: key.split(":")[0], rowId: row.id },
        });
        return 1;
      }
      return 0;
    })
    .immediate();
}
