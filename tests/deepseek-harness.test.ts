import { expect, test } from "bun:test";
import { deepseekArgv, deepseekParser } from "../src/harness/deepseek";
import type { RunSpec } from "../src/harness/types";

const spec = {
  runId: "r1",
  cwd: "/tmp/work",
  system: "STABLE CONTEXT",
  prompt: "find the strongest evidence",
  policy: { trust: "workspace", sandbox: "workspace-write", tools: "edit", approvals: "never", thinking: "medium", network: true, web: true, maxToolCalls: 20, maxMinutes: 10, maxCost: 1 },
  resume: "session-abc",
  sessionDir: "/tmp/sessions",
} as unknown as RunSpec;

test("the DeepSeek adapter drives the headless profile and resumes its session", () => {
  const argv = deepseekArgv(["dsh"], spec);
  expect(argv).toContain("--profile");
  expect(argv[argv.indexOf("--profile") + 1]).toBe("headless");
  expect(argv).toContain("--json");
  expect(argv).toContain("--permission-mode");
  expect(argv[argv.indexOf("--permission-mode") + 1]).toBe("workspace-write");
  expect(argv[argv.indexOf("--session-id") + 1]).toBe("session-abc");
  expect(argv.at(-1)).toBe("-");
});

test("the JSON projection becomes one session, text, thinking and tool pair", () => {
  let session = "";
  const parse = deepseekParser((id) => (session = id));
  const events = [
    parse({ type: "session", session: { sessionId: "s-1" } }),
    parse({ type: "thinking", text: "weighing the sources" }),
    parse({ type: "tool_call", id: "c1", name: "bash", arguments: { command: "rg -n scVI" } }),
    parse({ type: "tool_result", id: "c1", name: "bash", status: "completed" }),
    parse({ type: "text", text: "The strongest evidence is scIB." }),
    parse({ type: "final", answer: "The strongest evidence is scIB." }),
  ].flat();
  expect(session).toBe("s-1");
  expect(events.map((e) => e.kind)).toEqual(["session", "thinking", "tool", "tool", "text"]);
  expect(events.filter((e) => e.kind === "text")).toHaveLength(1);
  const [start, end] = events.filter((e) => e.kind === "tool") as { phase: string; ok?: boolean }[];
  expect(start?.phase).toBe("start");
  expect(end?.phase).toBe("end");
  expect(end?.ok).toBe(true);
});

test("a truncated projection yields the full structured answer from the final event", () => {
  const parse = deepseekParser(() => {});
  const text = JSON.stringify({ data: "脑图谱".repeat(1500) });
  parse({ type: "text", text: "Starting the review" });
  expect(parse({ type: "text", text: Buffer.from(text).subarray(0, 8192).toString(), truncated: true })).toEqual([]);
  expect(parse({ type: "final", text })).toEqual([{ kind: "text", text }]);
});

test("a final answer still shows when the stream carried no text event", () => {
  const parse = deepseekParser(() => {});
  const events = parse({ type: "final", answer: "Only in the final event." });
  expect(events).toEqual([{ kind: "text", text: "Only in the final event." }]);
});

test("a tool result without a start is still a complete pair, and failures carry the error", () => {
  const parse = deepseekParser(() => {});
  const events = parse({ type: "tool_result", id: "c9", name: "edit", status: "failed", error: { reason: "sandbox denied" } });
  expect(events.map((e) => (e.kind === "tool" ? e.phase : e.kind))).toEqual(["start", "end"]);
  expect((events[1] as { ok?: boolean }).ok).toBe(false);
});
