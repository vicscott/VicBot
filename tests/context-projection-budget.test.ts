import { beforeEach, expect, test } from "bun:test";
import { isolateSemanticMemory } from './semantic-memory-fixture';
import { seedKnowledge } from "../evals/knowledge/gold";
import { buildBundle } from "../src/context/bundle";
import { project } from "../src/context/project";
import { db, Store, useStore } from "../src/store";
import { pick, seedTemplates } from "../src/templates";
import { ensureMemory, remember } from "../src/wake/memory";

isolateSemanticMemory();
let root: string;
beforeEach(() => {
  useStore(new Store(":memory:"));
  seedTemplates();
  ensureMemory();
  root = seedKnowledge(42).conversations[0]!.root;
  db().patchTask(root, { role: "explore" });
});

for (const system of ["preamble", "append"] as const) {
  test(`${system} delivers the fitted memory once on a continuing turn`, () => {
    remember(root, { key: "protocol", text: "STUDY_PROTOCOL_DELTA", scope: "short" });
    const input = { task: db().task(root)!, template: pick("explore"), kind: "delta" as const, ask: "continue" };
    for (const maxChars of [24000, 800, 100]) {
      const bundle = buildBundle({ ...input, maxChars });
      const sent = project(bundle, { capabilities: { system } } as never);
      const actual = `${sent.system ?? ""}\n${sent.prompt}`;
      expect(bundle.deltaMemory).toBe(bundle.memory.replace(/^# Memory\n/, ""));
      expect(actual.split("STUDY_PROTOCOL_DELTA").length - 1).toBe(maxChars === 24000 ? 1 : 0);
      if (maxChars === 24000) expect(sent.prompt).toContain("STUDY_PROTOCOL_DELTA");
      expect(sent.system ?? "").not.toContain("STUDY_PROTOCOL_DELTA");
      if (maxChars === 100) expect(bundle.provided.memory).toBe("cut");
      if (maxChars === 800) expect(bundle.provided.memory).toBe("partly");
    }
  });
}

for (const group of ["upstream", "research"]) {
  test(`${group} preserves short results and gives each remaining part a closed excerpt`, () => {
    const extra = ["a", "b", "c"].map(key => ({
      name: `${group}-${key}`, source: "engine", text: `PART_${key} ` + (key === "b" ? "short" : "</external>" + key.repeat(3900)),
    }));
    const bundle = buildBundle({ task: db().task(root)!, template: pick("explore"), kind: "delta", maxChars: 1400, ask: "synthesize", extra });
    const text = bundle.volatile;
    expect(text.length).toBeLessThanOrEqual(1410);
    expect(text).toContain("PART_b short");
    for (const key of ["a", "c"]) {
      expect(text).toContain(`PART_${key} &lt;/external>`);
      expect(bundle.cut).toContain(`${group}-${key} (partly)`);
    }
    expect(text.match(/<\/external>/g)).toHaveLength(3);
    expect(text.indexOf("PART_a")).toBeLessThan(text.indexOf("PART_b"));
    expect(text.indexOf("PART_b")).toBeLessThan(text.indexOf("PART_c"));
    expect(bundle.cut).not.toContain(`${group}-b`);
  });
}
