#!/usr/bin/env bun
/**
 * Minimal third-party VicBot harness. It speaks the JSON-lines protocol documented in
 * docs/harness-plugins.md: hello -> ready, turn -> thinking|text|usage|done.
 *
 * Install: vic harness add examples/harness-echo --yes (or copy this directory to
 *          ~/.vicbot/harness/echo/), then `vic harness reload` or restart the daemon.
 * Try it:  VICBOT_HARNESSES=echo,pi vic serve
 */
import { createInterface } from "node:readline";

if (process.argv.includes("--version")) {
  console.log("echo 1.0.0");
  process.exit(0);
}

const write = (message: unknown): void => {
  process.stdout.write(`${JSON.stringify(message)}\n`);
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

for await (const line of createInterface({ input: process.stdin, terminal: false })) {
  let message: unknown;
  try {
    message = JSON.parse(line);
  } catch {
    continue; // A malformed line is not a protocol message.
  }
  if (!isRecord(message)) continue; // null, scalars and arrays are not messages either.
  if (message.t === "hello") {
    write({ t: "ready", session: "echo-1" });
  } else if (message.t === "turn") {
    // Validate the required field instead of coercing whatever arrived into a prompt.
    if (typeof message.prompt !== "string") {
      write({ t: "error", message: "turn prompt must be a string" });
      continue;
    }
    const prompt = message.prompt;
    const first = prompt.replace(/\s+/g, " ").trim().slice(0, 120);
    // A worker must file a verdict or the task ends with no-verdict. This fixed pass only makes the
    // transport example complete a smoke task; a real harness must report the actual result.
    const verdict = { decision: "pass", reason: "echo plugin: fixed transport reply" };
    write({ t: "thinking", d: "echoing the prompt" });
    write({ t: "text", d: `Echo: ${first}\n<verdict>${JSON.stringify(verdict)}</verdict>` });
    write({ t: "usage", in: prompt.length, out: 0, cacheRead: 0, cost: 0 });
    write({ t: "done", text: "" });
  }
  // Unknown message types and fields are ignored: protocol 1.x minors may add them.
}
