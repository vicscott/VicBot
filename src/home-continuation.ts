import { db } from "./store";
import { conversation, destination } from "./conversations";
import { externalChannelActor, readingWritable } from "./semantics/intake";
import { terms } from "./semantic";
import { readRequestEvidence } from "./continuity/request-evidence";
import { longNote } from "./wake/memory";
import { historyAccess as continuationSources } from './context/history-access';
import { memoryOwner } from "./memory/owner";
import type { Actor } from "./engine/tasks";
import type { ThreadRow } from "./types";

function accessible(id: string, actor: Actor) {
  if (actor.scope === "notify" || externalChannelActor(actor)) return null;
  const c = destination(id, actor);
  const t = c.executionId && db().task(c.executionId);
  if (
    !t ||
    t.meta.withheldAccess ||
    t.meta.actorScope === "notify" ||
    !readingWritable(t, actor) ||
    (actor.scope !== "full" && t.meta.actorDevice !== actor.device)
  )
    return null;
  return { c, t };
}

function opening(id: string) {
  const count = db()
    .db.query(`SELECT id FROM thread WHERE conversation_id=? AND author='person' AND kind='say' LIMIT 4`)
    .all(id).length;
  if (!count || count > 3) return [];
  const rows = db()
    .handoffRows(id)
    .filter((r) => r.kind !== "card");
  if (db().withdrawnBeforeDelivery(rows).size || rows.filter((r) => r.author === "person").length !== count) return [];
  return rows;
}

const normalize = (s: string) => s.normalize("NFKC").toLowerCase().trim();
const common = new Set(
  terms(
    "之前讨论过的那篇文章 继续上次研究 论文 帮我看看 我们 这个 那个 怎么 什么 分析 一下 请问 还记得吗 paper article previous continue discussion research",
  ),
);
const keywords = (s: string) =>
  new Set(terms(normalize(s)).filter((k) => k.length > 1 && !common.has(k) && !/^\d+$/.test(k)));
function subject(query: string) {
  const q = normalize(query);
  const names =
    q.match(
      /https?:\/\/[^\s，。！？]+|10\.\d{4,9}\/[-._;()/:a-z0-9]+|(?<=《)[^》]{3,}(?=》)|[a-z][a-z0-9_-]{4,}\d[a-z0-9_-]*/g,
    ) ?? [];
  return { names, query:q, want: keywords(q) };
}
function score({ names, query, want }: ReturnType<typeof subject>, body: string, have: Set<string>) {
  if (names.some((n) => body.includes(n))) return 20;
  // People typically omit the title brackets when referring to an earlier paper.
  if ([...body.matchAll(/《([^《》\n]{4,120})》/gu)].some(([, title]) => query.includes(title!))) return 20;
  let hits = 0;
  for (const k of want) if (have.has(k)) hits++;
  return hits >= 2 && hits >= want.size * 0.4 ? Math.min(10, hits) : 0;
}

export function homeSuggestion(id: string, actor: Actor) {
  return suggestion(id,actor,continuationSources());
}

function suggestion(id:string, actor:Actor, policy:ReturnType<typeof continuationSources>) {
  const sql = db().db;
  if (!sql.query("SELECT 1 FROM home_talk WHERE id=? AND continued_to IS NULL").get(id)) return null;
  const source = destination(id, actor);
  if (source.kind !== "standalone" || source.project || !policy.allowed(id) || actor.scope==='notify' || externalChannelActor(actor)) return null;
  if (source.executionId) {
    const current = accessible(id, actor);
    if (!current || current.t.meta.conversationOnly === "1" || current.t.meta.workspaceOnly==='1' || current.t.meta.memoryScope==='conversation') return null;
  }
  const rows = opening(id);
  const questions = rows.filter((r) => r.author === "person");
  if (!questions.length) return null;
  const matches = new Map<string, { id: string; title: string; row: number; score: number }>();
  const queries = questions.map((q) => subject(q.text));
  const names = [...new Set(queries.flatMap((q) => q.names))].slice(0, 12);
  // Keep exact article identifiers eligible even outside the recent text window.
  const exact = names.map(() => `instr(lower(th.text),?)>0`).join(" OR ");
  const history = sql
    .query(
      `SELECT th.id,th.conversation_id cid,substr(th.text,1,1500) text FROM thread th
    JOIN conversations c ON c.id=th.conversation_id WHERE th.id<? AND th.conversation_id<>? AND c.kind<>'branch'
    AND th.delivery='sent' AND th.kind IN ('say','report') AND coalesce(th.pointer,'')<>'home-context'
    AND (th.id>=? ${exact ? `OR ${exact}` : ""}) ORDER BY th.id DESC`,
    )
    .all(questions[0]!.id, id, questions[0]!.id - 3000, ...names) as { id: number; cid: string; text: string }[];
  const groups = new Map<string, typeof history>();
  for (const r of history) {
    const group = groups.get(r.cid) ?? [];
    group.push(r);
    groups.set(r.cid, group);
  }
  for (const [cid, group] of groups) {
    if(!policy.allowed(cid)) continue;
    const scores = questions.map(() => ({ value: 0, row: 0 }));
    for (const r of group) {
      const body = normalize(r.text);
      if (!queries.some((q) => q.names.some((n) => body.includes(n)) || [...q.want].some((k) => body.includes(k))))
        continue;
      const have = keywords(body);
      const values = queries.map((q) => score(q, body, have));
      if (!values.some(Boolean) || db().withdrawnBeforeDelivery([db().threadRow(r.id)!]).size) continue;
      values.forEach((value, i) => {
        if (value > scores[i]!.value) scores[i] = { value, row: r.id };
      });
    }
    const best = scores.reduce((a, b) => (a.value > b.value ? a : b));
    const total = scores.reduce((sum, s) => sum + s.value, 0);
    if (best.value < 4 && !(total >= 4 && scores.every((s) => s.value > 0))) continue;
    let target;
    try {
      target = accessible(cid, actor);
    } catch {
      continue;
    }
    if (!target || target.t.meta.conversationOnly === "1" || target.t.meta.workspaceOnly==='1' || target.t.meta.memoryScope === "conversation") continue;
    matches.set(cid, { id: cid, title: policy.title(cid,target.t.title), row: best.row, score: total });
  }
  // Agreement across independent answer traces can also identify a subject
  // whose wording changed. One incidental retrieval never triggers a transfer.
  const recalls = new Map<string, Map<string, number>>();
  for (const answer of rows) {
    if (!answer.traceId || answer.author !== "host") continue;
    const refs = sources(answer, actor, policy).filter((r) => r.id !== id && r.row && r.row < questions[0]!.id);
    const ref = refs[0];
    if (!ref?.row || refs.some((r) => r.id !== ref.id)) continue;
    const traces = recalls.get(ref.id) ?? new Map<string, number>();
    traces.set(answer.traceId, ref.row);
    recalls.set(ref.id, traces);
  }
  for (const [cid, traces] of recalls) {
    const prior = matches.get(cid);
    // Prefer the exact cited row over an echoed title in a model reply.
    if (prior && new Set(traces.values()).size===1) prior.row=[...traces.values()][0]!;
    if (traces.size < 2 || questions.length < 2) continue;
    const target = accessible(cid, actor);
    if (!target || target.c.kind === "branch" || target.t.meta.conversationOnly === "1" || target.t.meta.workspaceOnly==='1' || target.t.meta.memoryScope==='conversation' || !policy.allowed(cid)) continue;
    matches.set(cid, {
      id: cid,
      title: policy.title(cid,target.t.title),
      row: prior?.row ?? [...traces.values()][0]!,
      score: (prior?.score ?? 0) + traces.size * 3,
    });
  }
  const [best, next] = [...matches.values()].sort((a, b) => b.score - a.score);
  if (!best || (next && next.score >= best.score * 0.8)) return null;
  return { id: best.id, title: best.title, row: best.row, through: rows.at(-1)!.id };
}

/** Carry a quoted transcript, never replay commands, transfer attachments or reparent memories. */
export function continueHome(input: Record<string, unknown>, actor: Actor) {
  const id = String(input.id),
    target = String(input.target);
  return db()
    .db.transaction(() => {
      const prior = db().db.query("SELECT continued_to,through_row FROM home_talk WHERE id=?").get(id) as {
        continued_to: string | null;
        through_row: number | null;
      } | null;
      const dest = accessible(target, actor);
      if (!dest) throw Error("Conversation unavailable");
      destination(id, actor);
      if (prior?.continued_to === target && prior.through_row === input.through) return { id: target };
      const offer = homeSuggestion(id, actor);
      if (!offer || offer.id !== target || offer.through !== input.through) throw Error("接续建议已过期，请刷新对话。");
      const transcript = opening(id)
        .map((r) => `${r.author === "person" ? "用户" : "VicBot"} · #${r.id}\n${r.text}`)
        .join("\n\n");
      db().db.query("UPDATE home_talk SET continued_to=?,through_row=? WHERE id=?").run(target, offer.through, id);
      db().addThread({
        taskId: dest.t.id,
        author: "host",
        kind: "say",
        cardId: null,
        delivery: "sent",
        pointer: "home-context",
        text: `已接续首页对话。以下是之前的对话记录，仅供参考。\n\n${transcript}`,
      });
      return { id: target };
    })
    .immediate();
}

/** Resolve only the version read by this answer. Never substitute the latest note or an unrelated row. */
function sources(row: ThreadRow, actor: Actor, policy:ReturnType<typeof continuationSources>) {
  if (row.author !== "host" || row.delivery !== "sent") return [];
  const task = row.taskId && db().task(row.taskId);
  const evidence = task && row.traceId ? readRequestEvidence(task, `trace:${task.id}:${row.traceId}`) : null;
  const direct = db().db.query('SELECT note_id AS id,version FROM answer_note_source WHERE answer_id=?')
    .all(row.id) as {id:string;version:string}[];
  // Model context includes background notes even for unrelated arithmetic.
  // Only targeted retrieval/tool reads and direct citations can identify sources.
  const refs = new Map<string,{kind:string;id:string;version:string}>();
  for (const batch of evidence?.batches ?? []) {
    if (batch.source !== 'retrieval' && batch.source !== 'tool') continue;
    for (const ref of batch.reads) refs.set(`${ref.kind}:${ref.id}:${ref.version}`, {...ref,version:String(ref.version)});
  }
  for(const note of direct) refs.set(`note:${note.id}:${note.version}`,{kind:'note',...note});
  return [...refs.values()].flatMap((ref) => {
    if (ref.kind === "message") {
      const original = db().threadRow(Number(ref.id));
      const id = original?.conversationId;
      if (
        !id || !policy.allowed(id) ||
        id === row.conversationId ||
        original.delivery !== "sent" ||
        String(original.ts) !== ref.version ||
        db().withdrawnBeforeDelivery([original]).size
      )
        return [];
      try {
        const target = accessible(id, actor);
        return target ? [{ id, title: policy.title(id,target.t.title), row: original.id as number | null }] : [];
      } catch {
        return [];
      }
    }
    if (ref.kind !== "note") return [];
    const note = longNote(ref.id);
    if (!note || !note.recall || note.deleted || String(note.version) !== String(ref.version)) return [];
    const id = memoryOwner(note.source);
    if (!id) return [];
    try {
      if (!accessible(id, actor)) return [];
    } catch {
      return [];
    }
    const anchor = Number(/^row:(\d+)$/.exec(note.sourceRef ?? "")?.[1]);
    const original = anchor && db().threadRow(anchor);
    if (
      original &&
      (original.conversationId !== id || original.delivery !== "sent" || db().withdrawnBeforeDelivery([original]).size)
    )
      return [];
    return [{ id, title: note.topic || note.title, row: original ? original.id : null }];
  });
}

export function memoryLinks(params: URLSearchParams, actor: Actor) {
  const id = conversation(params.get("id") ?? "").id;
  destination(id, actor);
  const policy=continuationSources();
  const links: Record<number, ReturnType<typeof sources>> = {};
  for (const key of params.getAll("answer").slice(0, 100)) {
    if (!/^\d+$/.test(key)) continue;
    const row = db().threadRow(Number(key));
    if (row?.conversationId === id) links[row.id] = sources(row, actor, policy);
  }
  return { links, offer: params.has("opening") ? suggestion(id, actor, policy) : null };
}
