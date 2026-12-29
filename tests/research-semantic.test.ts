import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { intakeMessage, planMessage } from "../src/engine/intake";
import { parseManifest } from '../src/harness/manifest';
import { create as createNull } from '../src/harness/null';
import { harnesses, setHarnesses } from '../src/harness/registry';
import { PiSemanticProvider } from "../src/semantics/pi-provider";
import { setSemanticServiceForTest } from "../src/semantics";
import { SemanticService } from "../src/semantics/service";
import {
  SemanticProviderError,
  type SemanticProvider,
  type SemanticProviderCall,
  type SemanticRequest,
  type SemanticUnderstanding,
} from "../src/semantics/types";
import { Store, db, useStore } from "../src/store";
import type { Actor } from "../src/engine/tasks";
import { semanticTestService } from "./semantic-stub";

const ACTOR: Actor = { device: "research-test", scope: "full" };

function understanding(overrides: Partial<SemanticUnderstanding> = {}): SemanticUnderstanding {
  return {
    language: "en",
    intents: [{ kind: "request", confidence: 0.95 }],
    entities: [],
    references: [],
    relation: "new",
    informationNeed: "gather evidence for a research question",
    freshness: "none",
    conditions: [],
    needsClarification: false,
    clarification: null,
    capabilityIds: [],
    execution: { route: "explore", effort: "deep", shape: "orchestrated", web: true, research: true, chat: false },
    ...overrides,
  };
}

function scripted(answer: Partial<SemanticUnderstanding>): SemanticProvider & { calls: SemanticRequest[] } {
  const calls: SemanticRequest[] = [];
  return {
    id: "research-scripted",
    calls,
    async run(call: SemanticProviderCall) {
      calls.push(call.request);
      return { output: understanding(answer), model: "research-scripted-model" };
    },
  };
}

function install(provider: SemanticProvider): void {
  setSemanticServiceForTest(new SemanticService({ provider, cacheTtlMs: 0 }));
}

function liveTasks() {
  return db().tasks().filter((task) => task.status !== "cancelled");
}

describe("research routing through the semantic service", () => {
  beforeEach(() => {
    useStore(new Store(":memory:"));
    setSemanticServiceForTest(null);
  });
  afterEach(() => setSemanticServiceForTest(semanticTestService()));

  test('an explicit comparison survives a single standard turn without a web executor', async () => {
    const previous = harnesses();
    const manifest = parseManifest({id:'offline-test', name:'Offline', protocol:'1.3', entry:{kind:'in-process', module:'null', cmd:['true']}, probe:[], capabilities:{web:false}, routes:['explore'], roles:['worker'], serves:[]});
    try {
      setHarnesses([{manifest,adapter:createNull(manifest),available:true,version:'test',problem:null}]);
      install(scripted({research:{plan:'comparison',subquestions:[]},execution:{route:'explore',effort:'standard',shape:'single',web:true,research:true,chat:false}}));
      const plan = await planMessage('Compare the source evidence for both options.', {}, ACTOR);
      expect(plan.action).toBe('task');
      expect(plan.execution.research).toBeTrue();
      expect(plan.research?.plan).toBe('comparison');
    } finally { setHarnesses(previous); }
  });

  test("an English comparison decision pins the comparison plan and no fan-out", async () => {
    install(scripted({
      language: "en",
      research: { plan: "comparison", subquestions: [] },
    }));
    const result = await intakeMessage("Deep research a comparison of React and Vue for a small team", {}, ACTOR);
    const task = result.task!;
    expect(task.meta.research).toBe("1");
    expect(task.meta.researchPlan).toBe("comparison");
    expect(task.meta.researchFanout).toBeUndefined();
    expect(task.contract.acceptance.some((check) => check.kind === "citations")).toBeTrue();
    expect(liveTasks()).toHaveLength(1);
  });

  test("Chinese explicit sub-questions are copied from the decision and bounded on the task", async () => {
    const subquestions = ["2026年的政策有什么变化？", "谁会受到这些变化的影响？"];
    install(scripted({
      language: "zh",
      research: { plan: "general", subquestions },
    }));
    const result = await intakeMessage("深度研究这份政策，两个问题：\n1、2026年的政策有什么变化？\n2、谁会受到这些变化的影响？", {}, ACTOR);
    const task = result.task!;
    expect(task.meta.researchPlan).toBe("general");
    expect(JSON.parse(task.meta.researchFanout!)).toEqual(subquestions);
    expect(liveTasks()).toHaveLength(1);
  });

  test("Japanese and mixed-language requests use the same structured decision, not local wording", async () => {
    const subquestions = ["2026年に何が変わりましたか？", "誰が影響を受けますか？"];
    const provider = scripted({
      language: "ja",
      research: { plan: "general", subquestions },
    });
    install(provider);
    const first = await intakeMessage("詳細な調査：2026年に何が変わりましたか？誰が影響を受けますか？", {}, ACTOR);
    const second = await intakeMessage("deep research 中国の政策，2026年に何が変わりましたか？誰が影響を受けますか？", {}, ACTOR);
    expect(first.task!.meta.researchFanout).toBe(JSON.stringify(subquestions));
    expect(second.task!.meta.researchFanout).toBe(JSON.stringify(subquestions));
    expect(liveTasks()).toHaveLength(2);
  });

  test("a research decision without routing details degrades to the general plan", async () => {
    install(scripted({ research: null }));
    const result = await intakeMessage("Deep research the policy effect", {}, ACTOR);
    const task = result.task!;
    expect(task.meta.researchPlan).toBe("general");
    expect(task.meta.researchFanout).toBeUndefined();
    expect(liveTasks()).toHaveLength(1);
  });

  test("an unexpected sub-question count does not fan out or block the task", async () => {
    install(scripted({
      research: {
        plan: "general",
        subquestions: ["first question here", "second question here", "third question here", "fourth question here"],
      },
    }));
    const result = await intakeMessage("Deep research the policy effect", {}, ACTOR);
    const task = result.task!;
    expect(task.meta.researchPlan).toBe("general");
    expect(task.meta.researchFanout).toBeUndefined();
    expect(liveTasks()).toHaveLength(1);
  });

  test("an unknown research plan is refused before any task is created", async () => {
    install(scripted({ research: { plan: "made-up" as never, subquestions: [] } }));
    await expect(intakeMessage("Deep research the policy effect", {}, ACTOR)).rejects.toMatchObject({
      reason: "invalid-output",
      retryable: false,
    });
    expect(liveTasks()).toHaveLength(0);
  });

  test("a provider failure keeps the message retryable and creates no research task", async () => {
    install({
      id: "research-offline",
      async run() {
        throw new SemanticProviderError("provider-failed", "model offline", true);
      },
    });
    await expect(intakeMessage("Deep research the policy effect", {}, ACTOR)).rejects.toMatchObject({
      reason: "provider-failed",
      retryable: true,
    });
    expect(liveTasks()).toHaveLength(0);
  });

  test("the understand prompt asks for structured research routing and explicit sub-questions", async () => {
    let prompt = "";
    const provider = new PiSemanticProvider(async (call) => {
      prompt = call.prompt;
      return {
        ok: true,
        text: JSON.stringify(understanding()),
        reason: null,
        detail: null,
        retryable: false,
        runId: null,
        model: "prompt-test",
        usage: null,
      };
    });
    await provider.run({
      request: {
        requestId: "research-prompt",
        operation: "understand",
        text: "Deep research the policy effect",
        authorization: { taskId: "t_research", requestId: null, kinds: ["answer"], scope: "full" },
      },
      signal: new AbortController().signal,
      timeoutMs: 30_000,
    });
    expect(prompt).toContain('"research":null|{"plan":"general|comparison|quantitative"');
    expect(prompt).toContain("two or three");
  });
});
