import { expect, test } from "bun:test";
import { humanizeSourcePaths, presentTask, presentThreadRow } from "../src/references";
import type { Task, ThreadRow } from "../src/types";

test("internal memory paths render as conversation or note references", () => {
  const text = [
    "见 /Users/me/.vicbot/memory/short/t1234567890/told.md:2。",
    "另见 .vicbot/memory/short/t0987654321/facts.md。",
    "长期笔记：/Users/me/.vicbot/memory/long/notes/example-study-protocol.md:8",
    "目录：memory/manifest.md",
  ].join("\n");
  expect(humanizeSourcePaths(text)).toBe(
    [
      "见 来源：#t1234567890。",
      "另见 来源：#t0987654321。",
      "长期笔记：来源：长期记忆「example study protocol」",
      "目录：来源：长期记忆目录",
    ].join("\n"),
  );
});

test("ordinary repository paths are not rewritten", () => {
  const text = "Open src/engine/loop.ts:42 and /Users/me/project/memory/notes.md.";
  expect(humanizeSourcePaths(text)).toBe(text);
});

test("old task results and quoted thread rows are cleaned when read", () => {
  const raw = "/Users/me/.vicbot/memory/short/t1234567890/told.md:2";
  const task = presentTask({ result: `Remembered ${raw}` } as Task);
  const row = presentThreadRow({
    author: "host",
    text: `Earlier: ${raw}`,
    quote: { rowId: 1, author: "host", taskId: "t1234567890", text: `Quoted: ${raw}` },
  } as ThreadRow);
  const person = presentThreadRow({ author: "person", text: `My note: ${raw}` } as ThreadRow);

  expect(task.result).toBe("Remembered 来源：#t1234567890");
  expect(row.text).toBe("Earlier: 来源：#t1234567890");
  expect(row.quote?.text).toBe("Quoted: 来源：#t1234567890");
  expect(person.text).toBe(`My note: ${raw}`);
});
