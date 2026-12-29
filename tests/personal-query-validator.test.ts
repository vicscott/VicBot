import { describe, expect, test } from "bun:test";
import type { PersonalQuery } from "../src/answer/personal-query";
import { PiSemanticProvider } from "../src/semantics/pi-provider";
import type { SemanticRequest, SemanticUnderstanding } from "../src/semantics/types";
import { validateSemanticOutput, validateSemanticRequest } from "../src/semantics/validate";

const AUTH = { taskId: "t_test", requestId: null, kinds: ["answer"], scope: "standard" as const };

const REQUEST: SemanticRequest = {
  requestId: "req-personal-query",
  operation: "understand",
  text: "personal query under test",
  authorization: AUTH,
};

function understanding(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    language: "en",
    intents: [{ kind: "question", confidence: 0.9 }],
    entities: [],
    references: [],
    relation: "new",
    informationNeed: "which personal records the person refers to",
    freshness: "none",
    conditions: [],
    needsClarification: false,
    clarification: null,
    capabilityIds: [],
    execution: { route: "explore", effort: "quick", shape: "single", web: false, research: false, chat: false },
    ...overrides,
  };
}

function validateOutput(overrides: Record<string, unknown> = {}) {
  return validateSemanticOutput(REQUEST, understanding(overrides));
}

function validateQuery(personalQuery: unknown) {
  return validateOutput({ personalQuery });
}

function query(overrides: Partial<PersonalQuery> = {}): PersonalQuery {
  return {
    operation: "history",
    scope: "all",
    combine: "any",
    include: [["term-a", "术语甲"]],
    exclude: [],
    activity: "read",
    kind: "paper",
    ordinal: null,
    ...overrides,
  };
}

function acceptedPersonalQuery(result: ReturnType<typeof validateQuery>): PersonalQuery | null {
  expect(result.ok).toBeTrue();
  if (!result.ok) throw new Error(result.detail);
  return (result.value as SemanticUnderstanding).personalQuery ?? null;
}

async function understandPrompt(request: SemanticRequest = REQUEST): Promise<string> {
  const prompts: string[] = [];
  const provider = new PiSemanticProvider(async (call) => {
    prompts.push(call.prompt);
    return {
      ok: true,
      text: JSON.stringify(understanding()),
      reason: null,
      detail: null,
      retryable: false,
      runId: null,
      model: "test",
      usage: null,
    };
  });
  await provider.run({ request, signal: new AbortController().signal, timeoutMs: 30_000 });
  return prompts[0] ?? "";
}

describe("personalQuery validation", () => {
  test("an older understanding without personalQuery retains its legacy contract", () => {
    const result = validateOutput();
    expect(result.ok).toBeTrue();
    if (!result.ok) return;
    expect((result.value as SemanticUnderstanding).personalQuery).toBeUndefined();
  });

  test("an explicit null personalQuery is valid", () => {
    expect(acceptedPersonalQuery(validateQuery(null))).toBeNull();
  });

  test("accepts a legacy query that omits every optional field", () => {
    const legacy = query();
    const result = acceptedPersonalQuery(validateQuery(legacy));
    expect(result).toEqual(legacy);
    expect(result).not.toBeNull();
    if (!result) return;
    for (const key of ["view", "format", "fields", "excludeOrdinals", "correction"]) {
      expect(Object.prototype.hasOwnProperty.call(result, key)).toBeFalse();
    }
  });

  test("accepts profile, opinion and recommend operations without new fields", () => {
    for (const operation of ["profile", "opinion", "recommend"] as const) {
      const result = acceptedPersonalQuery(validateQuery(query({ operation })));
      expect(result?.operation).toBe(operation);
    }
  });

  test("accepts a previous view, format, requested fields and excluded positions", () => {
    const input = query({
      operation: "detail",
      scope: "previous",
      include: [],
      exclude: [],
      activity: "any",
      kind: "any",
      view: 2,
      format: "titles",
      fields: [" authors ", "methods", "authors"],
      excludeOrdinals: [1, 3, 1],
      correction: true,
    });
    expect(acceptedPersonalQuery(validateQuery(input))).toEqual({
      ...input,
      fields: ["authors", "methods"],
      excludeOrdinals: [1, 3],
    });
  });

  test("accepts false correction and empty optional arrays", () => {
    const result = acceptedPersonalQuery(validateQuery(query({ correction: false, fields: [], excludeOrdinals: [] })));
    expect(result?.correction).toBeFalse();
    expect(result?.fields).toEqual([]);
    expect(result?.excludeOrdinals).toEqual([]);
  });

  test("treats null optional fields as absent for older providers", () => {
    const legacy = query({ scope: "previous" });
    const result = acceptedPersonalQuery(validateQuery({
      ...legacy,
      view: null,
      format: null,
      fields: null,
      excludeOrdinals: null,
      correction: null,
    }));
    expect(result).toEqual(legacy);
  });

  test("accepts all five presentation formats", () => {
    for (const format of ["brief", "normal", "detailed", "titles", "table"] as const) {
      const result = acceptedPersonalQuery(validateQuery(query({ format })));
      expect(result?.format).toBe(format);
    }
  });

  test("keeps a new subject on scope=all without previous-list fields", () => {
    const switched = query({
      operation: "search",
      scope: "all",
      include: [],
      activity: "saved",
      kind: "review",
      ordinal: null,
    });
    expect(acceptedPersonalQuery(validateQuery(switched))).toEqual(switched);
  });

  test("trims and de-duplicates equivalent terms without changing their order", () => {
    const result = acceptedPersonalQuery(validateQuery(query({
      include: [[" term-a ", "术语甲", "term-a"]],
      exclude: [[" term-b ", "术语乙", "term-b"]],
    })));
    expect(result).not.toBeNull();
    if (!result) return;
    expect(result.include).toEqual([["term-a", "术语甲"]]);
    expect(result.exclude).toEqual([["term-b", "术语乙"]]);
  });

  test("rejects an unknown or missing enum value", () => {
    const cases: [keyof PersonalQuery, unknown][] = [
      ["operation", "browse"],
      ["operation", undefined],
      ["scope", "recent"],
      ["combine", "either"],
      ["activity", "forwarded"],
      ["kind", "news"],
    ];
    for (const [field, value] of cases) {
      const result = validateQuery({ ...query(), [field]: value });
      expect(result.ok).toBeFalse();
      if (!result.ok) expect(result.detail).toContain(`personalQuery.${field}`);
    }
  });

  test("rejects an unknown presentation format", () => {
    for (const format of ["", "full", "compact", 3, []]) {
      const result = validateQuery({ ...query(), format });
      expect(result.ok).toBeFalse();
      if (!result.ok) expect(result.detail).toContain("personalQuery.format");
    }
  });

  test("rejects a personalQuery that is not an object", () => {
    for (const value of ["read", 4, true, []]) {
      const result = validateQuery(value);
      expect(result.ok).toBeFalse();
      if (!result.ok) expect(result.detail).toContain("personalQuery must be null or an object");
    }
  });

  test("rejects include/exclude bounds and malformed clauses", () => {
    const cases: unknown[] = [
      [["one"], ["two"], ["three"], ["four"], ["five"], ["six"], ["seven"], ["eight"], ["nine"]],
      [[]],
      [["valid"], []],
      [Array.from({ length: 9 }, (_, index) => `term-${index}`)],
      [["x".repeat(121)]],
      [["   "]],
      [[42]],
      "not-an-array",
    ];
    for (const include of cases) {
      const result = validateQuery({ ...query(), include });
      expect(result.ok).toBeFalse();
      if (!result.ok) expect(result.detail).toContain("personalQuery.include");
    }
    const badExclude = validateQuery({ ...query(), exclude: [[""]] });
    expect(badExclude.ok).toBeFalse();
    if (!badExclude.ok) expect(badExclude.detail).toContain("personalQuery.exclude");
  });

  test("caps the total number of terms across clauses", () => {
    const include = Array.from({ length: 7 }, (_, group) =>
      Array.from({ length: 8 }, (_, term) => `term-${group}-${term}`));
    const result = validateQuery({ ...query(), include });
    expect(result.ok).toBeFalse();
    if (!result.ok) expect(result.detail).toContain("at most 48 terms in total");
  });

  test("rejects an out-of-range or non-integer ordinal", () => {
    for (const ordinal of [0, 41, 1.5, "2", undefined]) {
      const result = validateQuery({ ...query(), scope: "previous", ordinal });
      expect(result.ok).toBeFalse();
      if (!result.ok) expect(result.detail).toContain("personalQuery.ordinal");
    }
    expect(acceptedPersonalQuery(validateQuery({ ...query(), scope: "previous", ordinal: 40 }))?.ordinal).toBe(40);
  });

  test("requires scope=previous when an ordinal is present", () => {
    const result = validateQuery(query({ scope: "all", ordinal: 2 }));
    expect(result.ok).toBeFalse();
    if (!result.ok) expect(result.detail).toContain("personalQuery.ordinal requires personalQuery.scope=previous");
  });

  test("bounds view and requires scope=previous", () => {
    for (const view of [0, 41, 1.5, "2", true]) {
      const result = validateQuery({ ...query(), scope: "previous", view });
      expect(result.ok).toBeFalse();
      if (!result.ok) expect(result.detail).toContain("personalQuery.view");
    }
    expect(acceptedPersonalQuery(validateQuery({ ...query(), scope: "previous", view: 1 }))?.view).toBe(1);
    expect(acceptedPersonalQuery(validateQuery({ ...query(), scope: "previous", view: 4 }))?.view).toBe(4);
    expect(validateQuery({ ...query(), scope: "previous", view: 5 }).ok).toBeFalse();
    expect(acceptedPersonalQuery(validateQuery({ ...query(), scope: "previous", view: undefined }))).toEqual(query({ scope: "previous" }));
    const wrongScope = validateQuery(query({ scope: "all", view: 1 }));
    expect(wrongScope.ok).toBeFalse();
    if (!wrongScope.ok) expect(wrongScope.detail).toContain("personalQuery.view requires personalQuery.scope=previous");
  });

  test("bounds fields and rejects malformed names", () => {
    const cases: unknown[] = [
      "authors",
      42,
      Array.from({ length: 9 }, (_, index) => `aspect-${index}`),
      [""],
      [42],
      ["x".repeat(81)],
    ];
    for (const fields of cases) {
      const result = validateQuery({ ...query(), fields });
      expect(result.ok).toBeFalse();
      if (!result.ok) expect(result.detail).toContain("personalQuery.fields");
    }
    expect(acceptedPersonalQuery(validateQuery(query({ fields: [] })))?.fields).toEqual([]);
  });

  test("bounds excluded ordinals and requires scope=previous", () => {
    const cases: unknown[] = [
      "2",
      42,
      Array.from({ length: 21 }, (_, index) => index + 1),
      [0],
      [41],
      [1.5],
      ["2"],
    ];
    for (const excludeOrdinals of cases) {
      const result = validateQuery({ ...query(), scope: "previous", excludeOrdinals });
      expect(result.ok).toBeFalse();
      if (!result.ok) expect(result.detail).toContain("personalQuery.excludeOrdinals");
    }
    const duplicates = acceptedPersonalQuery(validateQuery(query({ scope: "previous", excludeOrdinals: [2, 2, 4] })));
    expect(duplicates?.excludeOrdinals).toEqual([2, 4]);
    const wrongScope = validateQuery(query({ scope: "all", excludeOrdinals: [1] }));
    expect(wrongScope.ok).toBeFalse();
    if (!wrongScope.ok) expect(wrongScope.detail).toContain("personalQuery.excludeOrdinals requires personalQuery.scope=previous");
  });

  test("rejects a non-boolean correction", () => {
    for (const correction of ["true", 1, [], {}]) {
      const result = validateQuery({ ...query(), correction });
      expect(result.ok).toBeFalse();
      if (!result.ok) expect(result.detail).toContain("personalQuery.correction");
    }
    expect(acceptedPersonalQuery(validateQuery(query({ correction: false })))?.correction).toBeFalse();
  });

  test("accepts prioritized soft clues and the bounded extended query fields", () => {
    const input = query({
      operation: "compare",
      scope: "previous",
      view: 2,
      clues: [[" heart rate ", "心率"], ["hrv"]],
      assumptions: [" the person means the earlier review "],
      relationRefs: [
        { from: 1, to: 2, kind: " cites " },
        { from: 1, to: 2, kind: "cites" },
        { from: 2, to: 3 },
      ],
      goal: " compare their methods ",
      evidenceNeeds: [" methods ", "sample size", "methods"],
      dateWindow: { from: "2023-01-01", to: "2024-12-31" },
      answerPreferences: [
        { scope: "answer", text: " brief " },
        { scope: "answer", text: "brief" },
        { scope: "evidence", text: "quote the source" },
      ],
      discovery: "connections",
    });
    expect(acceptedPersonalQuery(validateQuery(input))).toEqual({
      ...input,
      clues: [["heart rate", "心率"], ["hrv"]],
      assumptions: ["the person means the earlier review"],
      relationRefs: [{ from: 1, to: 2, kind: "cites" }, { from: 2, to: 3 }],
      goal: "compare their methods",
      evidenceNeeds: ["methods", "sample size"],
      dateWindow: { from: "2023-01-01", to: "2024-12-31" },
      answerPreferences: [
        { scope: "answer", text: "brief" },
        { scope: "evidence", text: "quote the source" },
      ],
      discovery: "connections",
    });
  });

  test("keeps extended fields absent for older providers and treats null as absent", () => {
    const legacy = query({ scope: "previous" });
    const result = acceptedPersonalQuery(validateQuery({
      ...legacy,
      clues: null,
      assumptions: null,
      relationRefs: null,
      goal: null,
      evidenceNeeds: null,
      dateWindow: null,
      answerPreferences: null,
      discovery: null,
    }));
    expect(result).toEqual(legacy);
    if (!result) return;
    for (const key of ["clues", "assumptions", "relationRefs", "goal", "evidenceNeeds", "dateWindow", "answerPreferences", "discovery"]) {
      expect(Object.prototype.hasOwnProperty.call(result, key)).toBeFalse();
    }
  });

  test("preserves explicitly empty extended arrays", () => {
    const result = acceptedPersonalQuery(validateQuery(query({
      scope: "previous",
      clues: [],
      assumptions: [],
      relationRefs: [],
      evidenceNeeds: [],
      answerPreferences: [],
    })));
    expect(result?.clues).toEqual([]);
    expect(result?.assumptions).toEqual([]);
    expect(result?.relationRefs).toEqual([]);
    expect(result?.evidenceNeeds).toEqual([]);
    expect(result?.answerPreferences).toEqual([]);
  });

  test("bounds prioritized clues without changing their order", () => {
    const cases: unknown[] = [
      "soft",
      [[]],
      Array.from({ length: 9 }, (_, index) => [`clue-${index}`]),
      [Array.from({ length: 9 }, (_, index) => `term-${index}`)],
      [[""]],
      [["x".repeat(121)]],
      [[42]],
      Array.from({ length: 7 }, (_, group) => Array.from({ length: 7 }, (_, term) => `term-${group}-${term}`)),
    ];
    for (const clues of cases) {
      const result = validateQuery({ ...query(), clues });
      expect(result.ok).toBeFalse();
      if (!result.ok) expect(result.detail).toContain("personalQuery.clues");
    }
    const ordered = acceptedPersonalQuery(validateQuery(query({ clues: [["second"], ["first"]] })));
    expect(ordered?.clues).toEqual([["second"], ["first"]]);
  });

  test("bounds assumptions, goal, evidence needs and scoped answer preferences", () => {
    const cases: [string, unknown][] = [
      ["assumptions", "uncertain"],
      ["assumptions", Array.from({ length: 9 }, (_, index) => `assumption-${index}`)],
      ["assumptions", [""]],
      ["assumptions", [42]],
      ["assumptions", ["x".repeat(401)]],
      ["goal", ""],
      ["goal", 42],
      ["goal", "x".repeat(601)],
      ["evidenceNeeds", "methods"],
      ["evidenceNeeds", Array.from({ length: 9 }, (_, index) => `evidence-${index}`)],
      ["evidenceNeeds", [""]],
      ["evidenceNeeds", [42]],
      ["evidenceNeeds", ["x".repeat(401)]],
      ["answerPreferences", "brief"],
      ["answerPreferences", Array.from({ length: 7 }, (_, index) => ({ scope: "answer", text: `preference-${index}` }))],
      ["answerPreferences", [{ scope: "answer", text: "" }]],
      ["answerPreferences", [{ scope: "other", text: "brief" }]],
      ["answerPreferences", [{ scope: "answer", text: 42 }]],
      ["answerPreferences", [42]],
      ["answerPreferences", [{ scope: "answer", text: "x".repeat(301) }]],
    ];
    for (const [field, value] of cases) {
      const result = validateQuery({ ...query(), [field]: value });
      expect(result.ok).toBeFalse();
      if (!result.ok) expect(result.detail).toContain(`personalQuery.${field}`);
    }
  });

  test("bounds relation references and requires the selected previous view", () => {
    const cases: unknown[] = [
      "relations",
      Array.from({ length: 13 }, (_, index) => ({ from: 1, to: index + 2 })),
      [{ from: 0, to: 2 }],
      [{ from: 1, to: 41 }],
      [{ from: 1, to: 2, kind: "" }],
      [{ from: 1, to: 2, kind: "x".repeat(81) }],
      [{ from: 1, to: 1 }],
      [42],
    ];
    for (const relationRefs of cases) {
      const result = validateQuery({ ...query(), scope: "previous", relationRefs });
      expect(result.ok).toBeFalse();
      if (!result.ok) expect(result.detail).toContain("personalQuery.relationRefs");
    }
    const wrongScope = validateQuery(query({ scope: "all", relationRefs: [{ from: 1, to: 2 }] }));
    expect(wrongScope.ok).toBeFalse();
    if (!wrongScope.ok) expect(wrongScope.detail).toContain("personalQuery.relationRefs requires personalQuery.scope=previous");
    expect(acceptedPersonalQuery(validateQuery(query({ relationRefs: [] })))?.relationRefs).toEqual([]);
  });

  test("validates an inclusive ISO date window", () => {
    const cases: unknown[] = [
      "2024-01-01",
      42,
      [],
      { from: "2024-1-1" },
      { from: "2024-02-31" },
      { from: "2024-13-01" },
      { from: 20240101, to: "2024-12-31" },
      { to: "2024-12-32" },
      { from: null, to: null },
      {},
      { from: "2024-05-01", to: "2024-01-01" },
    ];
    for (const dateWindow of cases) {
      const result = validateQuery({ ...query(), dateWindow });
      expect(result.ok).toBeFalse();
      if (!result.ok) expect(result.detail).toContain("personalQuery.dateWindow");
    }
    expect(acceptedPersonalQuery(validateQuery(query({ dateWindow: { from: "2024-01-01" } })))?.dateWindow)
      .toEqual({ from: "2024-01-01", to: null });
    expect(acceptedPersonalQuery(validateQuery(query({ dateWindow: { to: "2024-12-31" } })))?.dateWindow)
      .toEqual({ from: null, to: "2024-12-31" });
  });

  test("accepts every discovery view without changing the operation enum", () => {
    for (const discovery of ["timeline", "connections", "open-questions", "recap", "gaps"] as const) {
      const result = acceptedPersonalQuery(validateQuery(query({ operation: "list", discovery })));
      expect(result?.operation).toBe("list");
      expect(result?.discovery).toBe(discovery);
    }
    for (const discovery of ["discover", "timeline ", "", 42, []]) {
      const result = validateQuery({ ...query(), discovery });
      expect(result.ok).toBeFalse();
      if (!result.ok) expect(result.detail).toContain("personalQuery.discovery");
    }
  });

  test("the understand prompt names the extended personalQuery shape and generic guidance", async () => {
    const prompt = await understandPrompt();
    for (const field of [
      "profile|opinion|recommend", "view", "format", "fields", "excludeOrdinals", "correction",
      "clues", "assumptions", "relationRefs", "goal", "evidenceNeeds", "dateWindow", "answerPreferences", "discovery",
    ]) {
      expect(prompt).toContain(field);
    }
    expect(prompt).toContain("natural equivalents in both English and Chinese");
    expect(prompt).toContain("narrower related terms");
    expect(prompt).toContain("Return null for general conversation");
    expect(prompt).toContain("Optional personalQuery fields stay absent unless the person asked");
    expect(prompt).toContain("require scope=previous");
    expect(prompt).not.toContain("Example:");
  });

  test("conversation context is bounded structured state only in the understand prompt", async () => {
    const conversation = {
      taskId: "t_context",
      relation: "followup" as const,
      intents: ["recall" as const],
      subject: "reading list",
      views: [{ view: 1, count: 3, focus: 2, subject: "sleep" }],
    };
    const prompt = await understandPrompt({ ...REQUEST, conversation });
    expect(prompt).toContain("<conversation_context>");
    expect(prompt).toContain('"taskId":"t_context"');
    expect(prompt).toContain('"relation":"followup"');
    expect(prompt).toContain('"focus":2');
    expect(prompt).not.toContain("raw transcript");
    const injected = { ...conversation, messages: ["hidden prior turn"] } as unknown as SemanticRequest["conversation"];
    const hardened = await understandPrompt({ ...REQUEST, conversation: injected });
    expect(hardened).not.toContain("hidden prior turn");
    const classify = await understandPrompt({ ...REQUEST, operation: "classify", labels: ["question"], conversation });
    expect(classify).not.toContain("<conversation_context>");
    expect(classify).toContain("<allowed_labels>");
    const empty = await understandPrompt({ ...REQUEST, conversation: {} });
    expect(empty).not.toContain("<conversation_context>");
  });

  test("request validation accepts only bounded structured conversation context", () => {
    const context = {
      taskId: "t_context",
      relation: "followup" as const,
      intents: ["recall" as const, "question" as const],
      subject: "reading list",
      views: [{ view: 1, count: 3, focus: 2, subject: "sleep" }],
    };
    expect(validateSemanticRequest({ ...REQUEST, conversation: context })).toBeNull();
    const raw = { messages: ["hidden prior turn"] } as unknown as SemanticRequest["conversation"];
    expect(validateSemanticRequest({ ...REQUEST, conversation: raw })).toContain("raw history is not accepted");
    const cases: SemanticRequest["conversation"][] = [
      { taskId: "" },
      { taskId: "x".repeat(129) },
      { relation: "sideways" as never },
      { intents: ["unknown" as never] },
      { intents: ["recall", "recall"] },
      { subject: "x".repeat(201) },
      { views: Array.from({ length: 5 }, (_, index) => ({ view: index + 1, count: 1, focus: null })) },
      { views: [{ view: 1, count: -1, focus: null }] },
      { views: [{ view: 1, count: 2, focus: 41 }] },
      { views: [{ view: 1, count: 2, focus: 3 }] },
      { views: [{ view: 1, count: 1, focus: null }, { view: 1, count: 1, focus: null }] },
      { views: [{ view: 1, count: 1, focus: null, title: "hidden title" } as never] },
    ];
    for (const conversation of cases) {
      expect(validateSemanticRequest({ ...REQUEST, conversation })).not.toBeNull();
    }
  });

  test("rejects a missing required field inside an otherwise valid personalQuery", () => {
    const { exclude: _exclude, ...withoutExclude } = query();
    const result = validateQuery(withoutExclude);
    expect(result.ok).toBeFalse();
    if (!result.ok) expect(result.detail).toContain("personalQuery.exclude");
  });
});
