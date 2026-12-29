import { afterAll, beforeEach, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openCard } from "../src/engine/host";
import { createTask } from "../src/engine/create";
import { applyEvent, applyEventWithSemantics } from "../src/server";
import { intakeMessage } from "../src/engine/intake";
import { wake } from "../src/engine/loop";
import { intake } from "../src/engine/tasks";
import { answerCard } from "../src/engine/tasks";
import { setFlag, resetFlags } from "../src/flags";
import { loadHarnesses } from "../src/harness/registry";
import { SemanticService } from "../src/semantics/service";
import { setSemanticServiceForTest } from "../src/semantics";
import {
  SemanticProviderError,
  type SemanticProvider,
  type SemanticProviderCall,
  type SemanticRequest,
  type SemanticUnderstanding,
} from "../src/semantics/types";
import { Store, db, useStore } from "../src/store";
import { seedTemplates } from "../src/templates";
import { traceReport } from "../src/trace-report";
import {
  linkTrace,
  observeIntakeRun,
  openTrace,
  spansFor,
  traceById,
  traceByClientMessage,
  traceView,
  tracesForCard,
  tracesForRequest,
  withTrace,
} from "../src/trace";
import { ensureMemory } from "../src/wake/memory";
import type { Actor, IntakeOptions } from "../src/engine/tasks";

const ORIGINAL_HOME = process.env.VICBOT_HOME;
const ORIGINAL_MEMORY = process.env.VICBOT_MEMORY_DIR;
const me: Actor = { device: "test", scope: "full" };
const loaded = loadHarnesses();

beforeEach(async () => {
  await loaded;
  process.env.VICBOT_HOME = mkdtempSync(join(tmpdir(), "vicbot-intake-trace-"));
  process.env.VICBOT_MEMORY_DIR = join(process.env.VICBOT_HOME, "memory");
  process.env.VICBOT_HARNESSES = "null";
  process.env.VICBOT_NULL_DELAY_MS = "5";
  useStore(new Store(":memory:"));
  seedTemplates();
  ensureMemory();
  resetFlags();
  setFlag("execution.resolver", true);
  setFlag("bots.ephemeral", true);
  setSemanticServiceForTest(null);
});

afterAll(() => {
  if (ORIGINAL_HOME === undefined) delete process.env.VICBOT_HOME;
  else process.env.VICBOT_HOME = ORIGINAL_HOME;
  if (ORIGINAL_MEMORY === undefined) delete process.env.VICBOT_MEMORY_DIR;
  else process.env.VICBOT_MEMORY_DIR = ORIGINAL_MEMORY;
});

function understanding(overrides: Partial<SemanticUnderstanding> = {}): SemanticUnderstanding {
  return {
    language: "zh",
    intents: [{ kind: "smalltalk", confidence: 0.9 }],
    entities: [],
    references: [],
    relation: "new",
    informationNeed: "a synthetic request",
    freshness: "none",
    conditions: [],
    needsClarification: false,
    clarification: null,
    capabilityIds: [],
    execution: { route: "explore", effort: "quick", shape: "single", web: false, research: false, chat: true },
    ...overrides,
  };
}

function install(provider: SemanticProvider): void {
  setSemanticServiceForTest(new SemanticService({ provider, cacheTtlMs: 0 }));
}

function contextTask(): ReturnType<typeof createTask> {
  const task = createTask({
    goal: "A synthetic conversation",
    route: "explore",
    effort: "quick",
    role: "chat",
    meta: { actorDevice: me.device, actorScope: me.scope },
  });
  db().patchTask(task.id, { status: "done", result: "earlier answer" });
  return db().task(task.id)!;
}

function pendingQuestion(title = "Which cohort?"): string {
  const task = createTask({
    goal: "Collect the missing answer",
    route: "explore",
    effort: "quick",
    meta: { actorDevice: me.device, actorScope: me.scope },
  });
  db().patchTask(task.id, { status: "waiting_input", statusReason: title });
  return task.id;
}

function cardFor(taskId: string, title = "Which cohort?"): string {
  return openCard({
    taskId,
    kind: "question",
    title,
    body: title,
    options: [],
    allowText: true,
  }).id;
}

test("a card answer is its own request, linked from the card through the attempt to the task's ending", async () => {
  const taskId = pendingQuestion();
  const origin = openTrace({ clientMsgId: "cm-card-origin" });
  linkTrace(origin, taskId);
  const cardId = withTrace(origin, () => cardFor(taskId));
  expect(traceById(origin)?.status).toBe('waiting_input');
  expect(traceById(origin)?.answerRow).toBeGreaterThan(0);
  const answered = answerCard(cardId, null, "68 attendees", me);

  expect(answered.traceId).toBeTruthy();
  // The stored card names the same request, so a later card read can still open the trace.
  expect(db().card(cardId)?.traceId).toBe(answered.traceId!);
  const trace = traceView(answered.traceId!)!;
  expect(trace.taskId).toBe(taskId);
  expect(trace.cardId).toBe(cardId);
  expect(trace.originTrace).toBe(origin);
  expect(trace.clientMsgId).toBeNull();
  expect(trace.requestRef).toBe(`card:${cardId}`);
  // The answer is the new input; the card's own message keeps the request that displayed it.
  const answerEvent = db().inbox(taskId).find((event) => event.kind === "answer");
  expect(answerEvent?.traceId).toBe(trace.traceId);

  await wake(taskId, db().claimInbox(taskId));
  const ended = traceView(trace.traceId)!;
  expect(ended.status).toBe("done");
  expect(ended.endedAt).not.toBeNull();
  expect(spansFor(trace.traceId).some((span) => span.kind === "attempt")).toBe(true);
  expect(spansFor(trace.traceId).some((span) => span.kind === "run")).toBe(true);
  expect(JSON.stringify(ended)).not.toContain("68 attendees");
});

test("a refused card answer is a terminal rejected request, and a later valid answer gets its own trace", () => {
  const taskId = pendingQuestion();
  const cardId = cardFor(taskId);

  expect(() => answerCard(cardId, "not-an-option", null, me)).toThrow("unknown option");
  const rejected = tracesForCard(cardId).find((row) => row.status === "rejected");
  expect(rejected).toBeDefined();
  expect(rejected!.clientMsgId).toBeNull();
  expect(rejected!.taskId).toBe(taskId);
  expect(rejected!.cardId).toBe(cardId);
  expect(rejected!.endedAt).not.toBeNull();
  expect(JSON.stringify(traceView(rejected!.traceId))).not.toContain("not-an-option");
  expect(traceReport().outcomes.rejected).toBeGreaterThanOrEqual(1);

  const answered = answerCard(cardId, null, "The 2019 cohort", me);
  expect(answered.traceId).toBeTruthy();
  expect(answered.traceId).not.toBe(rejected!.traceId);
  const answerEvent = db().inbox(taskId).find((event) => event.kind === "answer" && event.traceId === answered.traceId);
  expect(answerEvent).toBeDefined();
});

test("the event entry returns the stored card answer's request", () => {
  const taskId = pendingQuestion();
  const cardId = cardFor(taskId);
  const answered = applyEvent({ type: "answer", cardId, text: "event answer" }, me) as { traceId?: string };
  expect(answered.traceId).toBeTruthy();
  expect(traceById(answered.traceId!)?.cardId).toBe(cardId);
  expect(db().card(cardId)?.traceId).toBe(answered.traceId!);
});

test("an unknown card id still leaves a rejected request trace without inventing a task", () => {
  expect(() => answerCard("c_missing", null, "anything", me)).toThrow("no such card");
  const refused = tracesForRequest("card:c_missing");
  expect(refused).toHaveLength(1);
  expect(refused[0]!.status).toBe("rejected");
  expect(refused[0]!.clientMsgId).toBeNull();
  expect(refused[0]!.taskId).toBeNull();
  expect(refused[0]!.endedAt).not.toBeNull();
});

test("a semantic timeout keeps the real run it made and leaves the request retryable", async () => {
  const context = contextTask();
  const raw = "SYNTHETIC-RAW-TIMEOUT-TEXT";
  const timeoutProvider: SemanticProvider & { calls: SemanticRequest[] } = {
    id: "timed-out",
    calls: [],
    async run(call: SemanticProviderCall) {
      this.calls.push(call.request);
      const now = Date.now();
      observeIntakeRun({
        taskId: context.id,
        attemptId: "ta_timeout",
        runId: "r_timeout",
        harness: "pi",
        began: now - 3,
        ended: now,
        status: "stopped",
        real: true,
        started: true,
        startAt: now - 3,
        model: { at: now, status: "unknown", modelRequests: 1, tokens: null, cost: null },
      });
      throw new SemanticProviderError("timeout", "the model call exceeded its deadline", true);
    },
  };
  install(timeoutProvider);

  await expect(intakeMessage(raw, { context: context.id, clientMsgId: "cm-timeout", budgetMs: 20_000 }, me))
    .rejects.toMatchObject({ reason: "timeout" });

  const refused = tracesForRequest("cm-timeout");
  expect(refused).toHaveLength(1);
  expect(refused[0]!.status).toBe("timeout");
  expect(refused[0]!.clientMsgId).toBeNull();
  expect(refused[0]!.taskId).toBe(context.id);
  expect(refused[0]!.endedAt).not.toBeNull();
  const kinds = spansFor(refused[0]!.traceId).map((span) => span.kind);
  expect(kinds).toContain("run");
  expect(kinds).toContain("model");
  expect(JSON.stringify(traceView(refused[0]!.traceId))).not.toContain(raw);
  expect(traceReport().outcomes.timeout).toBeGreaterThanOrEqual(1);

  // The refused delivery was never admitted, so the same id can be decided again.
  install({ id: "recovered", async run() { return { output: understanding(), model: "synthetic" }; } });
  const recovered = await intakeMessage(raw, { context: context.id, clientMsgId: "cm-timeout" }, me);
  expect(recovered.replayed).toBeUndefined();
  expect(traceByClientMessage("cm-timeout")).not.toBeNull();
  const attempts = tracesForRequest("cm-timeout");
  expect(attempts).toHaveLength(2);
  expect(attempts.filter((row) => row.status === "timeout")).toHaveLength(1);
});

test("a preflight refusal is traceable and does not claim the message identity", async () => {
  const options: IntakeOptions = { taskId: "t_missing", clientMsgId: "cm-preflight" };
  await expect(intakeMessage("SYNTHETIC-RAW-REFUSED-TEXT", options, me)).rejects.toThrow("no task t_missing");
  const refused = tracesForRequest("cm-preflight");
  expect(refused).toHaveLength(1);
  expect(refused[0]!.status).toBe("rejected");
  expect(refused[0]!.clientMsgId).toBeNull();
  expect(refused[0]!.endedAt).not.toBeNull();
  expect(JSON.stringify(refused[0])).not.toContain("SYNTHETIC-RAW-REFUSED-TEXT");
  expect(traceByClientMessage("cm-preflight")).toBeNull();
});

test("the HTTP entry records a conflict beside the admitted message and does not replay it", async () => {
  install({ id: "accepted", async run() { return { output: understanding(), model: "synthetic" }; } });
  const body = { type: "say", text: "the first HTTP message", id: "delivery-conflict-1", clientMsgId: "cm-server-conflict" };
  await applyEventWithSemantics(body, me);
  await expect(applyEventWithSemantics({ ...body, id: "delivery-conflict-2", text: "a different HTTP message" }, me))
    .rejects.toMatchObject({ status: 409 });
  const admitted = traceByClientMessage("cm-server-conflict")!;
  const refused = tracesForRequest("cm-server-conflict").find((row) => row.status === "conflict");
  expect(refused).toBeDefined();
  expect(refused!.clientMsgId).toBeNull();
  expect(refused!.originTrace).toBe(admitted.traceId);
  expect(refused!.endedAt).not.toBeNull();
  expect(JSON.stringify(refused)).not.toContain("a different HTTP message");
});

test("a reused client message id records the conflict beside the admitted request", () => {
  const cwd = process.env.VICBOT_HOME!;
  const first = intake("the first message", { route: "explore", effort: "quick", cwd, clientMsgId: "cm-conflict" }, me);
  expect(first.task).toBeDefined();
  const second = intake("a different message", { route: "explore", effort: "quick", cwd, clientMsgId: "cm-conflict" }, me);
  expect(second.conflict).toBeTruthy();

  const admitted = traceByClientMessage("cm-conflict")!;
  const refused = tracesForRequest("cm-conflict").filter((row) => row.status === "conflict");
  expect(refused).toHaveLength(1);
  expect(refused[0]!.clientMsgId).toBeNull();
  expect(refused[0]!.taskId).toBe(admitted.taskId);
  expect(refused[0]!.originTrace).toBe(admitted.traceId);
  expect(refused[0]!.endedAt).not.toBeNull();
  expect(JSON.stringify(refused[0])).not.toContain("a different message");
});
