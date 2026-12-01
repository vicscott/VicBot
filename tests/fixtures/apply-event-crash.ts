/**
 * Crash-boundary fixture for the atomic intake test. Run it in a real child process with a
 * throwaway VICBOT_HOME: `process.exit` while a SQLite transaction is open leaves the same
 * uncommitted write a daemon crash would, and the parent can inspect the reopened store and memory
 * directory.
 *
 * `before-commit` dies at the idempotency write, after intake has written its database rows.
 * `after-commit` runs the whole write and exits before any HTTP response can be written.
 * `before-effects` dies after the commit, before any memory file is materialized.
 * `mid-effect` dies after the first memory file is written, before its journal row is removed.
 * `mid-told` dies after the told.md line is appended, before that journal row is removed.
 * `mid-note` dies when the note's row is being cleared, after the manifest was rebuilt.
 *
 * The message is an idea so the accepted write produces both a long note and a told.md line.
 */
import { applyEvent } from "../../src/server";
import { db } from "../../src/store";
import type { Actor } from "../../src/engine/tasks";

type Mode = "before-commit" | "after-commit" | "before-effects" | "mid-effect" | "mid-told" | "mid-note";
const mode = process.argv[2] as Mode;
if (!["before-commit", "after-commit", "before-effects", "mid-effect", "mid-told", "mid-note"].includes(mode)) {
  console.error(`unknown mode ${String(process.argv[2])}`);
  process.exit(2);
}

const actor: Actor = { device: "device-crash", scope: "full" };
const event = {
  id: "crash-1",
  type: "say",
  text: "/idea I think we could add a weekly recap view.",
  fresh: true,
};

if (mode === "before-commit") db().remember = () => process.exit(9);
if (mode === "before-effects") db().memoryEffect = () => process.exit(9);
if (mode === "mid-effect") db().finishMemoryEffect = () => process.exit(9);
if (mode === "mid-told") {
  const finish = db().finishMemoryEffect.bind(db());
  db().finishMemoryEffect = (id: string) => {
    if (db().memoryEffect(id)?.target.endsWith("told.md")) process.exit(9);
    finish(id);
  };
}
if (mode === "mid-note") {
  const finish = db().finishMemoryEffect.bind(db());
  db().finishMemoryEffect = (id: string) => {
    if (db().memoryEffect(id)?.target.includes("long/notes")) process.exit(9);
    finish(id);
  };
}

applyEvent(event, actor);
if (mode === "after-commit") process.exit(9);

// The induced crash should have fired before this point.
console.error("the induced crash did not happen");
process.exit(10);
