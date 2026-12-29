import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { seedKnowledge } from "../evals/knowledge/gold";
import { digestFromBundle, sourceStates } from "../src/consistency";
import { buildBundle, type Bundle } from "../src/context/bundle";
import { forgetTopic, refreshTopic, topicForRoot } from "../src/recent-topic";
import { db, Store, useStore } from "../src/store";
import { pick, seedTemplates } from "../src/templates";
import { ensureMemory } from "../src/wake/memory";

let root: string;
let home: string;
let previous: string | undefined;
beforeEach(() => {
  previous = process.env.VICBOT_MEMORY_DIR;
  home = mkdtempSync(join(tmpdir(), "vic-turn-context-"));
  process.env.VICBOT_MEMORY_DIR = home;
  useStore(new Store(":memory:"));
  seedTemplates();
  ensureMemory();
  root = seedKnowledge(42).conversations[0]!.root;
  db().patchTask(root, { role: "explore", meta: { project: "study" } });
});

afterEach(() => {
  if (previous === undefined) delete process.env.VICBOT_MEMORY_DIR;
  else process.env.VICBOT_MEMORY_DIR = previous;
  rmSync(home, { recursive: true, force: true });
});

function decide(text: string) {
  const row = db().addThread({ taskId: root, author: "person", kind: "say", delivery: "sent", pointer: null, cardId: null, text });
  refreshTopic(root, { eventId: `decision-${row.id}` });
  return String(row.id);
}

function render(role: "triage" | "explore") {
  return buildBundle({ task: { ...db().task(root)!, role }, template: pick(role), kind: "bundle", ask: "按之前的决定继续" });
}
function digest(bundle: Bundle, rootId = root) {
  return digestFromBundle({ rootId, ask: bundle.ask, obtained: bundle.obtained, provided: bundle.provided });
}

for (const role of ["triage", "explore"] as const) {
  test(`${role} checks the revision it selected even after the topic is rebuilt`, () => {
    const first = decide("决定：主分析样本量改用 n=41。");
    const before = render(role);
    const old = topicForRoot(root)!;
    expect(before.obtained.decisionSnapshot?.revision).toBe(old.revision);
    expect(before.obtained.decisions).toEqual([first]);
    expect(forgetTopic(old.topicId)).toBe(true);
    expect(topicForRoot(root)).toBeNull();
    expect(digest(before).decisions).toMatchObject([{ ref: first, state: "current", value: "41" }]);
    const second = decide("决定：主分析样本量更正为 n=58。");
    const after = render(role);
    expect(after.obtained.decisions).toEqual([second]);
    expect(digest(after).decisions.filter(f => f.state === "current").map(f => f.value)).toEqual(["58"]);
    expect(digest(before).decisions.map(f => f.value)).toEqual(["41"]);
    expect(sourceStates(digest(before)).decisions[0]?.state).toBe("provided");
    expect(digest(before, "unrelated-root").decisions).toEqual([]);
    expect(digest({ ...before, obtained: { ...before.obtained, decisions: [] } }).decisions).toEqual([]);
  });
}

test("a project move invalidates the previous scope for new turn decisions", () => {
  decide("决定：主分析样本量改用 n=41。");
  expect(render("explore").obtained.decisions).toHaveLength(1);
  db().patchTask(root, { meta: { project: "different-study" } });
  for (const role of ["triage", "explore"] as const) {
    const next = render(role);
    expect(next.obtained.decisions).toEqual([]);
    expect(next.obtained.decisionSnapshot).toBeUndefined();
    expect(digest(next).decisions).toEqual([]);
  }
});
