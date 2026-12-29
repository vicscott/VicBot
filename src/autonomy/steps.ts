/**
 * The two engine moments a delivered result passes through: it is recorded, and it is depended on.
 *
 * Recorded: a committed `done` result is stamped with the input version it was computed from. That
 * stamp is what makes "the table is still based on v2" a fact in the record instead of a guess about
 * the text.
 *
 * Depended on: a step whose dependency's result is based on an input version older than the current,
 * unconfirmed one does not start on its own. It is parked with the reason and the version, the other
 * ready steps continue, and every step blocked by the same conflict shares one question. The parent's
 * own synthesis is held the same way, because it consumes the same stale results.
 *
 * Waiting is local: a parked step holds no worker lease and no inbox event, so the execution resource is
 * released while the person decides.
 */
import { db } from "../store";
import { FINAL, type AttachmentRef, type Task } from "../types";
import { kick } from "../wake/kick";
import { ensureConfirmation } from "./approvals";
import {
  INPUT_SUBJECT,
  ROOT_SUBJECT,
  confirmedVersion,
  currentVersion,
  dependencySubject,
  partLabel,
  readResults,
  recordStatedVersion,
  recordSubjectVersion,
  resultDigest,
  resultStamp,
  stampResult,
  staleResults,
  subjectOf,
  versionAt,
  waitReasonFor,
  type ResultVersion,
} from "./versions";
import { parkStep, waitOf, type StepWait } from "./waits";
import { parseInputVersion } from "./input-text";

/** Where the delivered result came from: the task and, when there is one, the run that produced it. */
function resultSource(task: Task): string {
  const run = db().runs(task.id).at(-1);
  return run ? `task ${task.id} run ${run.id}` : `task ${task.id}`;
}

/**
 * The oldest input version among the results this step consumed.
 *
 * A plan part consumes the parts it depends on; a root's deliverable consumes its plan. When a step
 * was released before a correction arrived, its dependencies still carry the version they used, and
 * that older number — not the version current at delivery — is what the step actually ran on.
 */
function consumedInput(root: Task, task: Task): number | null {
  const parts = task.parentId
    ? db().children(task.parentId).filter((sibling) => task.dependsOn.includes(sibling.planKey ?? ""))
    : db().children(task.id);
  let ceiling: number | null = null;
  for (const part of parts) {
    const stamp = resultStamp(root, subjectOf(part));
    if (!stamp?.usedInput) continue;
    ceiling = ceiling === null ? stamp.usedInput.version : Math.min(ceiling, stamp.usedInput.version);
  }
  return ceiling;
}

/**
 * Records what a finished step was computed from.
 *
 * Only a committed `done` with text is a delivery. A blocked, failed or cancelled step delivered
 * nothing, and a repeated terminal write carries the same text, which is the same delivery.
 *
 * The stamp is what the step could actually have consumed, not what happens to be current when it
 * finishes: a correction that arrived after it started did not reach it, and claiming the newer version
 * would hide that its result still needs a re-run.
 */
export function recordStepResult(task: Task, now = Date.now()): void {
  if (task.status !== "done") return;
  const text = (task.result ?? "").trim();
  if (!text) return;
  const rootId = task.rootId || task.id;
  const root = db().task(rootId);
  if (!root) return;
  const run = db().runs(task.id).at(-1);
  // Three ceilings, and the smallest wins: what existed when the run started, what the parts it
  // consumed were computed from, and the version the person's approval actually released it on. The
  // last one is the point of "an old approval does not authorize a newer version": a step released on
  // v3 that starts after v4 was recorded is still a v3 result, and the deliverable must say so.
  const ceilings: number[] = [];
  const atStart = versionAt(root, INPUT_SUBJECT, run?.startedAt ?? now);
  if (atStart) ceilings.push(atStart.version);
  const consumed = consumedInput(root, task);
  if (consumed !== null) ceilings.push(consumed);
  const released = waitOf(task);
  if (released?.state === "released") ceilings.push(released.version);
  const used = ceilings.length ? { subject: INPUT_SUBJECT, version: Math.min(...ceilings) } : null;
  stampResult(rootId, {
    subject: subjectOf(task),
    taskId: task.id,
    digest: resultDigest(text),
    usedInput: used,
    deliveredAt: now,
  });
  if (used) {
    db().ledger({
      taskId: task.id,
      runId: null,
      action: "autonomy.result",
      initiator: "engine",
      device: null,
      detail: { result: subjectOf(task), inputSubject: INPUT_SUBJECT, inputVersion: used.version, source: resultSource(task) },
    });
  }
}

/**
 * A person's own words when they state or correct the input version.
 *
 * This is the production intake: the message text is read here, so a correction reaches the record
 * without anybody re-typing it into an API. Only an explicit statement counts — a question about a
 * version, a quotation, a negation and a reference to what was said before are all rejected by the
 * parser, and an ordinary message simply has none.
 */
export function recordTextVersion(task: Task, text: string, source: string, now = Date.now()): ResultVersion | null {
  const stated = parseInputVersion(text);
  if (!stated) return null;
  const rootId = task.rootId || task.id;
  const root = db().task(rootId);
  if (!root) return null;
  const recorded = recordStatedVersion(rootId, INPUT_SUBJECT, stated.version, source, stated.text, now);
  if (recorded?.created && !FINAL.includes(root.status)) {
    // The plan has to re-evaluate what can run: a step that would consume an older result now waits for
    // the person. The event is keyed by the version, so re-sending the same correction is one wake-up.
    db().enqueue(rootId, "child", { initiator: "person", autonomyVersion: recorded.version!.version }, `autonomy:coordinate:${rootId}:${recorded.version!.version}`);
    kick();
  }
  return recorded?.created ? recorded.version : null;
}

/**
 * The boundary a deliverable must carry when it rests on results computed from an older input.
 *
 * A correction can arrive after the step was released and while it runs. The step then delivers on the
 * version it was authorized for, and the deliverable says so instead of presenting the older numbers as
 * current. Returns null when nothing is stale.
 */
export function deliveryBoundary(task: Task, now = Date.now()): string | null {
  if (task.status !== "done") return null;
  if (task.parentId) return null;
  const root = db().task(task.id);
  if (!root) return null;
  const stale = staleResults(root, INPUT_SUBJECT).filter((entry) => entry.subject !== ROOT_SUBJECT);
  if (!stale.length) return null;
  const current = stale[0]!.current;
  const lines = [
    "## Results computed from an older input",
    ...stale.map((entry) => `- ${partLabel(entry.subject)}: computed from ${partLabel(INPUT_SUBJECT)} v${entry.usedInput.version}`),
    `The input is now v${current.version} (source ${current.source}, decision ${current.decision}); these results were not recomputed.`,
  ];
  db().ledger({
    taskId: task.id,
    runId: null,
    action: "autonomy.delivery.stale",
    initiator: "engine",
    device: null,
    detail: { inputVersion: current.version, results: stale.map((entry) => ({ subject: entry.subject, used: entry.usedInput.version })) },
  });
  return lines.join("\n");
}

export interface Blocker {
  subject: string;
  version: ResultVersion;
}

/**
 * Whether a dependency's delivered result is based on an input version that still needs a decision.
 *
 * A newer version that the person already decided — confirmed or rejected — does not block: the
 * decision is what the work was waiting for, and the deliverable says which results need re-running.
 * A result with no stamp is not called stale; there is nothing to compare.
 */
export function staleBlocker(root: Task, resultSubject: string): Blocker | null {
  const stamp = resultStamp(root, resultSubject);
  if (!stamp?.usedInput) return null;
  const current = currentVersion(root, stamp.usedInput.subject);
  if (!current) return null;
  if (current.version <= stamp.usedInput.version) return null;
  if (current.decision !== "unconfirmed") return null;
  return { subject: stamp.usedInput.subject, version: current };
}

function capitalize(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function blockerReason(root: Task, blocker: Blocker, stalePart: string): string {
  const base = waitReasonFor(blocker.subject, blocker.version, confirmedVersion(root, blocker.subject));
  const stale = `${partLabel(stalePart)} is still based on v${resultStamp(root, stalePart)?.usedInput?.version ?? "?"}.`;
  return `${capitalize(stale)} ${base}`;
}

/**
 * Filters the steps that are otherwise ready to run.
 *
 * A ready step is held back only when one of its dependencies delivered a result based on an older,
 * undecided input version. The dependent steps that share that dependency share one question. Nothing is
 * parked for a dependency with no result stamp at all: that is a plan whose upstream part has not
 * delivered yet, which the ordinary dependency rule already handles.
 */
export function gateReadySteps(parent: Task, ready: readonly Task[], now = Date.now()): Task[] {
  const store = db();
  const rootId = parent.rootId || parent.id;
  const root = store.task(rootId) ?? parent;
  const allowed: Task[] = [];
  const groups = new Map<string, { version: ResultVersion; waits: StepWait[]; reason: string }>();

  for (const step of ready) {
    let blocked: { blocker: Blocker; stalePart: string } | null = null;
    for (const key of step.dependsOn) {
      const resultSubject = dependencySubject(parent.id, key);
      const blocker = staleBlocker(root, resultSubject);
      if (blocker) {
        blocked = { blocker, stalePart: resultSubject };
        break;
      }
    }
    if (!blocked) {
      allowed.push(step);
      continue;
    }
    const reason = blockerReason(root, blocked.blocker, blocked.stalePart);
    const wait = parkStep({ task: step, subject: blocked.blocker.subject, version: blocked.blocker.version.version, reason, now });
    // A step that could not be parked stays where it is; the next pass retries. Starting it would run
    // work on an input version the person has not decided on, which is the one thing this gate stops.
    if (!wait) continue;
    const group = groups.get(blocked.blocker.subject);
    if (group) group.waits.push(wait);
    else groups.set(blocked.blocker.subject, { version: blocked.blocker.version, waits: [wait], reason });
  }

  for (const [subject, group] of groups) {
    ensureConfirmation({ root, subject, version: group.version, reason: group.reason, waits: group.waits, now });
  }
  if (groups.size && parent.status === "waiting_child") {
    const why = `waiting for you to decide on ${[...groups.keys()].map(partLabel).join(", ")}`;
    if (parent.statusReason !== why) store.patchTask(parent.id, { statusReason: why });
  }
  return allowed;
}

/**
 * Holds the parent's own synthesis when every part is done but a result it would consume is stale.
 *
 * Returns true when the caller must not synthesize yet. The parent keeps `waiting_child` — it is still
 * the plan's parent — and the wait record is what keeps it from starting. Releasing it wakes the plan,
 * which runs this check again and then synthesizes normally.
 */
export function gateSynthesis(parent: Task, parts: readonly Task[], now = Date.now()): boolean {
  const store = db();
  const rootId = parent.rootId || parent.id;
  const root = store.task(rootId) ?? parent;
  const blocking = parts.map((part) => ({ part, blocker: staleBlocker(root, subjectOf(part)) })).filter((entry) => entry.blocker !== null);
  const first = blocking[0];
  if (!first?.blocker) return false;
  const existing = waitOf(parent);
  if (existing && existing.state === "waiting" && existing.scope === "synthesis") return true;
  const resultSubject = subjectOf(first.part);
  const reason = blockerReason(root, first.blocker, resultSubject);
  const wait = parkStep({ task: parent, subject: first.blocker.subject, version: first.blocker.version.version, reason, scope: "synthesis", now });
  if (!wait) return false;
  ensureConfirmation({ root, subject: first.blocker.subject, version: first.blocker.version, reason, waits: [wait], now });
  store.patchTask(parent.id, { statusReason: reason });
  return true;
}

/**
 * The intake seam: a correction of the input a piece of work is computed from.
 *
 * Personal mode gets this from the record of what the person said — the correction phase writes it with
 * the message row as the source, so the version can always be traced back to words the person actually
 * sent. Re-recording the same words is not a new version: the digest is the identity.
 */
export function recordInputVersion(rootId: string, text: string, source: string, now = Date.now()): ResultVersion | null {
  const record = recordSubjectVersion(rootId, INPUT_SUBJECT, source, text, now);
  return record?.version ?? null;
}

/**
 * New material the person attached to a message is new input, if results already exist to be stale.
 *
 * The digest is the content identity of the files, so re-sending the same file is not a correction. A
 * first upload before anything was delivered is not a correction either: there is no earlier input to
 * correct, and calling it one would ask the person a question with no answer.
 */
export function recordInputMaterial(task: Task, attachments: readonly AttachmentRef[], source: string, now = Date.now()): ResultVersion | null {
  if (!attachments.length) return null;
  const store = db();
  const rootId = task.rootId || task.id;
  const root = store.task(rootId);
  if (!root) return null;
  if (!readResults(root).length) return null;
  const digests = attachments.map((attachment) => store.storedAttachment(attachment.id)?.sha256 ?? attachment.id).sort();
  return recordInputVersion(rootId, digests.join(":"), source, now);
}
