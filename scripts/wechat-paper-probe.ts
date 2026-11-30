/**
 * A local, repeatable probe of the WeChat paper inbox path.
 *
 * It drives the real signed callback handler — the same code a loopback or proxy POST reaches —
 * with a fresh temporary memory directory and an in-memory store. It never contacts WeChat, never
 * fetches the network and never runs a real model: a `/paper` briefing task is created and its
 * stored first-run context is inspected, then a local worker using the null harness settles the
 * task. That settlement checks the durable task and review plumbing only; it says nothing about
 * research quality.
 *
 * Run: bun scripts/wechat-paper-probe.ts
 */
import { randomBytes } from "node:crypto";
import { lstatSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";

const home = mkdtempSync(join(tmpdir(), "vicbot-wechat-probe-"));
const stat = lstatSync(home);
const real = realpathSync(home);
const tempRoot = realpathSync(tmpdir());
const uid = typeof process.getuid === "function" ? process.getuid() : stat.uid;
if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== uid || !real.startsWith(tempRoot + sep)) {
  throw new Error(`refusing to use an unexpected temporary directory: ${home}`);
}

// These must be set before the modules that read them at import time.
process.env.VICBOT_HOME = home;
process.env.VICBOT_MEMORY_DIR = join(home, "memory");
process.env.VICBOT_HARNESSES = "null";

const { Store, db, useStore } = await import("../src/store");
const { seedTemplates } = await import("../src/templates");
const { ensureMemory } = await import("../src/wake/memory");
const { handleWechatRequest, newWechatState, tagValue, wechatSignature } = await import("../src/wechat");
const { loadHarnesses } = await import("../src/harness/registry");
import type { InboxEvent } from "../src/types";

const TOKEN = randomBytes(12).toString("hex");
const OPENID = "probe_openid";
const TS = String(Math.floor(Date.now() / 1000));
const NONCE = randomBytes(8).toString("hex");
const cfg = {
  token: TOKEN,
  aesKey: null,
  appId: null,
  appSecret: null,
  openIds: new Set([OPENID]),
  publicHost: "callback.test",
  callbackHost: "127.0.0.1",
  callbackPort: 0,
  path: "/wechat",
  api: "http://wechat.test",
  requireSafe: false,
  allowPublicBind: false,
  readArticles: false,
};

useStore(new Store(":memory:"));
seedTemplates();
ensureMemory();
await loadHarnesses();

const state = newWechatState();
let seq = 0;

function message(text: string): string {
  const id = `probe-${++seq}`;
  return [
    "<xml>",
    "<ToUserName><![CDATA[gh_probe]]></ToUserName>",
    `<FromUserName><![CDATA[${OPENID}]]></FromUserName>`,
    `<CreateTime>${TS}</CreateTime>`,
    "<MsgType><![CDATA[text]]></MsgType>",
    `<Content><![CDATA[${text}]]></Content>`,
    `<MsgId>${id}</MsgId>`,
    "</xml>",
  ].join("");
}

async function post(text: string): Promise<string> {
  const signature = wechatSignature(TOKEN, TS, NONCE);
  const req = new Request(`http://callback.test/wechat?timestamp=${TS}&nonce=${NONCE}&signature=${signature}`, {
    method: "POST",
    headers: { host: "callback.test", "content-type": "text/xml" },
    body: message(text),
  });
  const res = await handleWechatRequest(req, cfg, state, { now: () => Date.now(), deadlineMs: 10_000 });
  const body = await res.text();
  const content = tagValue(body, "Content");
  if (content === null) throw new Error(`not a text reply: ${body.slice(0, 300)}`);
  return content;
}

function section(title: string, body: string): void {
  console.log(`\n## ${title}\n${body}`);
}

const failures: string[] = [];
function check(ok: boolean, what: string): void {
  console.log(`${ok ? "ok " : "FAIL"} ${what}`);
  if (!ok) failures.push(what);
}

try {
  const P1 = "Title: Retrieval-Augmented Generation for Cohort Discovery\nhttps://arxiv.org/abs/2401.12345 #RAG #epidemiology";
  const P2 = "Title: Cohort Discovery with Language Models\nhttps://arxiv.org/abs/2402.54321 #RAG #cohort";

  const first = await post(`/paper ${P1}`);
  section("first paper reply", first);
  const saved1 = db().savedSources()[0]!;
  check(db().countSavedSources() === 1, "the first paper created exactly one library record");
  check(/Saved:/.test(first) && /Briefing #/.test(first), "the first reply saves the paper and starts a briefing");

  const second = await post(`/paper ${P2}`);
  section("related paper reply", second);
  check(db().countSavedSources() === 2, "the second paper created one more library record (no duplicate)");
  check(/Related saved record/.test(second), "the second reply recalls a related saved record");
  check(second.includes(saved1.title ?? "") || second.includes(saved1.url), "the recall names the first record exactly");

  const repost = await post(`/paper save ${P1}`);
  section("repost of the first paper", repost);
  check(/Already saved/.test(repost), "reposting the first paper keeps the existing record");
  check(db().countSavedSources() === 2, "reposting did not create a third record");
  check(db().tasks().length === 2, "two distinct papers started two briefings; the save-only repost started none");

  const briefings = db().tasks().sort((a, b) => a.createdAt - b.createdAt);
  const secondBriefing = briefings[1]!;
  const start = db()
    .inbox(secondBriefing.id)
    .find((row: InboxEvent) => row.kind === "start")!;
  const blocks = (start.payload.context ?? []) as { name: string; text: string; source?: string }[];
  const recall = blocks.find((b) => b.name === "library-recall");
  section("briefing record", JSON.stringify({
    id: secondBriefing.id,
    goal: secondBriefing.goal,
    route: secondBriefing.route,
    effort: secondBriefing.effort,
    web: secondBriefing.web,
    contract: secondBriefing.contract,
    meta: secondBriefing.meta,
    job: start.status,
    blocks: blocks.map((b) => `${b.name} (${b.text.length} chars)`),
  }, null, 2));
  section("library-recall context sent to the worker", recall?.text ?? "(missing)");
  check(secondBriefing.meta.paper === db().savedSources().find((s) => s.url.includes("2402.54321"))!.id, "the briefing is tied to the second library record");
  check(secondBriefing.contract.acceptance.some((a) => a.id === "review" && a.kind === "judge"), "the briefing carries the judge review contract");
  check(blocks.map((b) => b.name).join(",") === "paper,library-recall,memory-recall", "the first run receives paper, library-recall and memory-recall blocks");
  check(!!recall && (recall.text.includes(saved1.title ?? "") || recall.text.includes(saved1.url)), "the first-run context recalls the first record exactly");
  check(start.status === "pending", "the briefing start job is pending before the worker starts");

  const intakeRows = db()
    .ledgerRows(undefined, 100)
    .filter((row) => row.action === "paper.intake");
  section("paper.intake ledger", JSON.stringify(intakeRows.map((row) => row.detail), null, 2));
  check(intakeRows.length === 3, "every post recorded one paper.intake ledger row");
  check(Number(intakeRows[1]!.detail.matches) >= 1, "the second intake's ledger records at least one recall match");

  // Local end-to-end only: the null harness returns a fixed reply and a fixed passing verdict.
  // It proves the durable task and review plumbing, not that the briefing is useful research.
  const { idle, startWorker, stopWorker } = await import("../src/wake/worker");
  startWorker();
  try {
    await idle();
  } finally {
    stopWorker();
  }
  const settled = db().task(secondBriefing.id)!;
  const runs = db().runs(secondBriefing.id);
  const checks = db().checks(secondBriefing.id);
  section("null-harness outcome (plumbing only)", JSON.stringify({
    status: settled.status,
    runs: runs.map((r) => ({ purpose: r.purpose, verdict: r.verdictSource, harness: r.harness })),
    checks: checks.map((c) => ({ id: c.checkId, kind: c.kind, ok: c.ok })),
    result: settled.result?.slice(0, 200),
  }, null, 2));
  check(settled.status === "done", "the local null-harness worker settled the briefing");
  check(checks.some((c) => c.checkId === "review" && c.ok), "the judge review check passed under the null harness");
  console.log("NOTE: the null harness uses a fixed reply and verdict; this is task/review plumbing, not research quality.");

  console.log(`\n${failures.length ? `FAILED: ${failures.length}` : "all WeChat paper probes passed"}`);
  if (failures.length) process.exitCode = 1;
} finally {
  const after = lstatSync(home);
  if (after.isDirectory() && !after.isSymbolicLink() && after.uid === uid && realpathSync(home) === real) {
    rmSync(home, { recursive: true, force: true });
  }
}
