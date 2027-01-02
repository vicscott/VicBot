import { beforeEach, expect, test } from "bun:test";
import { db, Store, useStore } from "../src/store";
import { createTask } from "../src/engine/create";
import { hostSay } from "../src/engine/host";
import { answerHostTurn } from "../src/answer/decide";
import { seedTemplates } from "../src/templates";
import { saveSource, removeSource } from "../src/library";
import { backfillKnowledge } from "../src/knowledge/backfill";
import { articleAbstract } from "../src/knowledge/article-index";
import { knowledgeQuery } from "../src/knowledge/graph";
import { grantForContext } from "../src/context/scope";
import { answerProposal, proposalForRow } from "../src/kg";
import { knowledgeOnlyTask } from "../src/knowledge/intent";
import { commitMemory } from "../src/memory-commit";
import { longNotes } from "../src/wake/memory";

const actor = { device: "local", scope: "full" as const };
beforeEach(() => { useStore(new Store(":memory:")); seedTemplates(); });
function fixture() {
  const title = "Science｜个体体色发育如何改变物种形成的命运？";
  const source = saveSource({url:"https://example.org/polymorphism",title,doi:"10.1234/colors"}).item;
  const t = createTask({title,goal:title,route:"explore",effort:"standard"});
  const preview = hostSay("公众号速览 · 科学\n\n基于 32 套单倍型基因组组装构建图结构泛 \u200b基因组，发现 PiggyBac 及结构变异。",t.id,"say",source.id);
  const url = "https://example.org/abstract";
  const abstract = hostSay(`论文原文摘要 · PubMed\nColor polymorphism in Midas cichlids\n\nA pangenome uncovered structural variants.\n\n${url}`,t.id);
  const task = db().patchTask(t.id,{status:"done",meta:{...t.meta,articleSourceId:source.id,articleReading:"1",actorDevice:"local",readingDoi:source.doi!,readingPhase:"stop",previewRequestId:"a",articleRequestId:"b",previewRowId:String(preview.id),readingAbstractRequest:"a",readingAbstractRow:String(abstract.id),readingAbstractUrl:url}})!;
  return {task,source,preview,abstract};
}
test('a combined follow-up indexes only the delivered abstract as paper text', () => {
  const {task,source} = fixture();
  const title = 'Study title';
  const text = 'Original abstract on pangenome.';
  const row = hostSay(`Public source follow-up\n\nPaper abstract · PubMed\n${title}\n\n${text}\n\n${task.meta.readingAbstractUrl}\n\nOther book and video excerpts.`,task.id,'say',source.id);
  const meta = {...task.meta,readingAbstractRow:String(row.id),readingAbstractTitle:title,readingAbstractProvider:'PubMed',readingAbstract:text};
  db().patchTask(task.id,{meta});
  expect(articleAbstract(source)).toContain(text);
  expect(articleAbstract(source)).not.toContain('Other book');
  db().patchTask(task.id,{meta:{...meta,readingAbstract:'Changed publication'}});
  expect(articleAbstract(source)).toBe('');
});

function inferred() {
  return knowledgeQuery({query:"泛基因组",grant:grantForContext(null),includeStarts:true}).starts.find(p => p.node.label === "泛基因组")?.node.verification;
}

test("stopped preview and delivered abstract are searchable, without resuming or writing a personal fact", () => {
  const {task,source,preview} = fixture();
  saveSource({url:"https://example.org/atlas",title:"精神疾病多基因风险的转录组脑图谱"});
  expect(articleAbstract(source)).toContain("pangenome");
  expect(backfillKnowledge().articles).toBeGreaterThan(0);
  expect(backfillKnowledge()).toEqual({articles:0,reports:0});
  expect(inferred()).toBe("inferred");
  expect(db().task(task.id)).toEqual(task);
  expect(db().threadRow(preview.id)?.text).toContain("泛 \u200b基因组");
  const input = { grant: grantForContext(null), memoryEpoch: "test", language: "zh" as const };
  const result = answerHostTurn({...input, text:"有哪些关于泛基因组的文章", question:{kind:"personal",query:{operation:"history",scope:"all",activity:"any",kind:"any",ordinal:null,combine:"any",include:[["泛基因组", "pangenome"]],exclude:[]}}});
  expect(result?.synthesis).toBeUndefined();
  expect(result?.reply).toContain("体色");
  expect(result?.reply).not.toContain("脑图谱");
  expect(answerHostTurn({...input,text:"查看来源1",question:{kind:"source-lookup",ordinal:1}})?.reply).toContain(task.id);
  answerProposal(proposalForRow(preview.id)!.id,{skipped:true});
  expect(proposalForRow(preview.id)!.items.some(i => i.selected)).toBe(false);
  backfillKnowledge();
  expect(inferred()).toBeUndefined();
});

test("wrong DOI, inaccessible task, withdrawn abstract and removed sources never support an automatic term", () => {
  const {task,source,abstract} = fixture();
  expect(articleAbstract(source,()=>false)).toBe("");
  db().patchTask(task.id,{meta:{...task.meta,readingDoi:"10.1234/other"}});
  expect(articleAbstract(source)).toBe("");
  db().patchTask(task.id,{meta:task.meta});
  backfillKnowledge();
  expect(inferred()).toBe("inferred");
  db().db.query("UPDATE thread SET delivery='suppressed' WHERE id=?").run(abstract.id);
  expect(articleAbstract(source)).toBe("");
  expect(inferred()).toBeUndefined();
  db().db.query("UPDATE thread SET delivery='sent' WHERE id=?").run(abstract.id);
  removeSource(source.id);
  expect(inferred()).toBeUndefined();
  expect(backfillKnowledge().articles).toBe(0);
});

test("legacy blocked chat is restricted and explicit project work remains available", () => {
  const task = createTask({goal:"有哪些关于泛基因组的文章",title:"query",route:"explore",effort:"quick",role:"chat"});
  expect(knowledgeOnlyTask({...task,status:"blocked"})).toBe(true);
  expect(knowledgeOnlyTask({...task,role:"build",route:"build"})).toBe(false);
  commitMemory(task.id,[{key:"clean-topic",scope:"long",text:"图结构泛 \ufffd 基因组，  2.5 ± 0.3 μm"}],actor,{origin:"person",requireDone:false});
  expect(longNotes().some(note => JSON.stringify(note).includes("图结构泛基因组，2.5 ± 0.3 μm"))).toBe(true);
});
