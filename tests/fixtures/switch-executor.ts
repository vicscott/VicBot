import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * A real local harness process used by the switch acceptance test.
 *
 * It is a test stand-in, not a model provider: it never reaches the network and never claims to be Pi,
 * Codex or DeepSeek. It speaks the same JSON-lines protocol a third-party harness uses, so the host
 * exercises the real spawn/stdio/exit path rather than an in-process adapter.
 */
const id = process.argv[2] ?? "proc";
const mode = process.argv[3] ?? "first";
const cwd = process.cwd();
const report = join(cwd, "switch-report.json");

function send(message: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function first(prompt: string): void {
  const artifact = join(cwd, "artifact.txt");
  if (!existsSync(artifact)) writeFileSync(artifact, "executor-a result\n");
  const effects = join(cwd, "side-effects.log");
  writeFileSync(effects, (existsSync(effects) ? readFileSync(effects, "utf8") : "") + "first\n");
  send({ t: "text", d: `Drafted the first part of the report.\n<verdict>${JSON.stringify({ decision: "human", reason: "the threshold needs a person", ask: "Which threshold should the QC use?" })}</verdict>` });
  send({ t: "usage", in: 7, out: 5, cacheRead: 0, cost: 0 });
  send({ t: "done" });
}

function second(prompt: string): void {
  const artifact = join(cwd, "artifact.txt");
  const observed = {
    executor: id,
    mode,
    sawRecoveryRecord: prompt.includes("## Recovery record"),
    sawCompleted: prompt.includes("Check report-part passed"),
    sawArtifact: prompt.includes("artifact.txt") && prompt.includes("sha256"),
    sawMissing: prompt.includes("### Still missing"),
    sawBudget: prompt.includes("Tool calls:") && prompt.includes("left"),
    sawAuthorization: prompt.includes("capabilities") && prompt.includes("grant"),
    sawNoRepeat: prompt.includes("Do not repeat a completed side effect"),
    sawSourceVersion: prompt.includes("task:goal@v1"),
    artifactAlreadyExisted: existsSync(artifact),
    artifactBytesBefore: existsSync(artifact) ? readFileSync(artifact, "utf8").length : null,
    promptChars: prompt.length,
  };
  writeFileSync(report, `${JSON.stringify(observed, null, 2)}\n`);
  // A distinct second output, never a rewrite of the first executor's artifact.
  const runs = join(cwd, "second-runs.log");
  writeFileSync(runs, (existsSync(runs) ? readFileSync(runs, "utf8") : "") + "second\n");
  writeFileSync(join(cwd, "second-summary.txt"), "continued from the durable record\n");
  send({ t: "text", d: `Continued from the durable record and completed the remaining work.\n<verdict>${JSON.stringify({ decision: "pass", reason: "continued from the recorded work" })}</verdict>` });
  send({ t: "usage", in: 9, out: 6, cacheRead: 0, cost: 0 });
  send({ t: "done" });
}

function handle(line: string): void {
  let message: Record<string, unknown>;
  try {
    message = JSON.parse(line) as Record<string, unknown>;
  } catch {
    process.stderr.write(`${id}: bad line\n`);
    return;
  }
  if (message.t === "hello") {
    send({ t: "ready", session: `sess-${id}`, caps: {} });
    return;
  }
  if (message.t === "turn") {
    const prompt = typeof message.prompt === "string" ? message.prompt : "";
    if (mode === "first") first(prompt);
    else second(prompt);
  }
}

let buffer = "";
const decoder = new TextDecoder();
for await (const chunk of Bun.stdin.stream()) {
  buffer += decoder.decode(chunk, { stream: true });
  for (;;) {
    const newline = buffer.indexOf("\n");
    if (newline < 0) break;
    const line = buffer.slice(0, newline).trim();
    buffer = buffer.slice(newline + 1);
    if (line) handle(line);
  }
}
