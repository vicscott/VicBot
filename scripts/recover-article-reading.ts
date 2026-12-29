#!/usr/bin/env bun
/**
 * Recover a historical failed article reading from a completed work/verdict run.
 *
 * The default invocation is a read-only preflight. It opens the SQLite file with `readonly` and
 * `query_only`, runs no schema statement or migration, and prints the exact token, source version and
 * evidence digest needed for a later apply. Preflight may accept a validated standard-scope WeCom KF
 * article; apply still requires those values and a separate full-scope local actor. It never runs a
 * model, fetches the network, dispatches work or sends a message.
 *
 *   VICBOT_HOME=/path/to/home bun scripts/recover-article-reading.ts <task-id>
 *   VICBOT_HOME=/path/to/home bun scripts/recover-article-reading.ts <task-id> --apply \
 *     --confirm <token> --source-version <version> --evidence-digest <digest> [--run <run-id>]
 *
 * Stop the daemon before applying; the script refuses while the daemon lock exists. Use a temporary
 * VICBOT_HOME with synthetic data for tests and drills.
 */
import { applyArticleReadingRecovery, preflightArticleReadingRecovery } from "../src/article-reading-recovery";
import { DB_PATH } from "../src/config";

interface ParsedArgs {
  taskId: string | null;
  apply: boolean;
  runId?: string;
  confirmationToken?: string;
  sourceVersion?: string;
  evidenceDigest?: string;
}

function usage(problem?: string): never {
  if (problem) console.error(`refused: ${problem}`);
  console.error(`usage: bun scripts/recover-article-reading.ts <task-id> [--run <run-id>]
       bun scripts/recover-article-reading.ts <task-id> --apply --confirm <token> --source-version <version> --evidence-digest <digest> [--run <run-id>]
`);
  process.exit(2);
}

function parseArgs(argv: string[]): ParsedArgs {
  const allowed = new Set(["run", "confirm", "source-version", "evidence-digest"]);
  const values = new Map<string, string>();
  let taskId: string | null = null;
  let apply = false;
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]!;
    if (!argument.startsWith("--")) {
      if (taskId) usage(`unexpected argument: ${argument}`);
      taskId = argument;
      continue;
    }
    const body = argument.slice(2);
    const equals = body.indexOf("=");
    if (equals >= 0) {
      values.set(body.slice(0, equals), body.slice(equals + 1));
      continue;
    }
    if (body === "apply") {
      apply = true;
      continue;
    }
    if (body === "help") usage();
    if (!allowed.has(body)) usage(`unknown option: --${body}`);
    const value = argv[index + 1];
    if (!value || value.startsWith("--")) usage(`--${body} requires a value`);
    values.set(body, value);
    index += 1;
  }
  return {
    taskId,
    apply,
    runId: values.get("run"),
    confirmationToken: values.get("confirm"),
    sourceVersion: values.get("source-version"),
    evidenceDigest: values.get("evidence-digest"),
  };
}

const args = parseArgs(process.argv.slice(2));
if (!args.taskId) usage("a task id is required");

if (!args.apply) {
  const result = preflightArticleReadingRecovery({ dbPath: DB_PATH, taskId: args.taskId, runId: args.runId });
  console.log(JSON.stringify(result, null, 2));
  process.exit(result.status === "recoverable" ? 0 : 1);
}

if (!args.confirmationToken || !args.sourceVersion || !args.evidenceDigest) {
  usage("--apply needs --confirm, --source-version and --evidence-digest from the preflight");
}

const result = applyArticleReadingRecovery({
  dbPath: DB_PATH,
  taskId: args.taskId,
  runId: args.runId,
  actor: { device: "local-article-reading-recovery", scope: "full" },
  confirmationToken: args.confirmationToken,
  expectedSourceVersion: args.sourceVersion,
  expectedEvidenceDigest: args.evidenceDigest,
});
console.log(JSON.stringify(result, null, 2));
process.exit(result.status === "recovered" ? 0 : 1);
