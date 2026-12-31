import { disclosureFor, grantForTask, permissionDigest, type MemoryPurpose, type MemoryRecipient } from "../context/scope";
import { permitFor } from "../engine/attempt";
import { flag } from "../flags";
import type { HarnessPolicy } from "../harness/types";
import { db } from "../store";
import type { Run, Task } from "../types";
import { agentTool, toolsForRole } from "./agent-tools";
import { invokeAgentTool } from "./agent-memory";
import { captureToolRead } from "../governance/read-ledger";
import { memoryEpoch } from "./graph";

/**
 * The one host-side door to the Memory Service.
 *
 * An agent — Pi or a third-party stdio harness — asks by tool name. The host re-reads the task, its
 * current attempt, the grant and the memory epoch on every call. A name in the advertised tool list is
 * not permission: the task may have been retried, the attempt revoked, the grant narrowed or a note
 * corrected since the run started. Any of those refuses the call before a body is built.
 *
 * The callback returns a JSON string because that is what both wire protocols carry. An error is a
 * plain string too: the adapter turns it into a tool error and the run continues under the executor's
 * normal post-run permission check.
 */

export interface AgentToolBridge {
  names: string[];
  call(name: string, input: unknown): string;
}

export interface MemoryGatewayOptions {
  recipient: MemoryRecipient;
  harnessId: string;
  /** The task's job, unless the caller has a more precise one (verify, organize). */
  purpose?: MemoryPurpose;
  /** A knowledge-only run may read but may not propose or write. */
  readOnly?: boolean;
  talk?: Run['talkHistory'];
}

function purposeOf(task: Task, options: MemoryGatewayOptions): MemoryPurpose {
  if (options.purpose) return options.purpose;
  if (task.meta.kind === "librarian") return "organize";
  if (task.role === "chat" || task.role === "triage" || task.role === "chair" || task.role === "plan") return "question";
  return "research";
}

/**
 * Whether this run may see the Memory Service at all.
 *
 * The conditions mirror the existing knowledge-only gate and add two: a temporary child is not a
 * memory reader, and a review run is not one either. The service flag chooses fallback behaviour, not
 * permission; with `retrieval.unified` off no tool is advertised and the ordinary bundle path remains.
 */
function available(task: Task, policy: HarnessPolicy, options: MemoryGatewayOptions): boolean {
  if (task.meta.actorScope === "notify" || task.parentId) return false;
  if (task.meta.articleReading === "1" || task.meta.continuityBrief) return false;
  if (policy.tools === "none") return false;
  if (options.purpose === "verify" || task.role === "verify" || task.meta.kind === "self-review") return false;
  if (!flag("retrieval.unified")) return false;
  const grant = grantForTask(task);
  if (!grant.knowledge || !grant.caps.read) return false;
  return true;
}

const RECORD_SEARCH = new Set(['memory_search','knowledge_query','wiki_search','source_search']);

export function memoryGateway(task: Task, attemptId: string, policy: HarnessPolicy, cancelled: () => boolean, options: MemoryGatewayOptions): AgentToolBridge | null {
  if (!available(task, policy, options)) return null;
  const original = grantForTask(task);
  const digest = permissionDigest(original);
  const epoch = memoryEpoch();
  const purpose = purposeOf(task, options);
  const readOnly = options.readOnly === true || policy.tools === "knowledge";
  const recall = options.talk?.recall;
  const overview = recall === true && options.talk?.overview === true;
  const names = toolsForRole(original.role)
    .filter(tool => recall === undefined || (tool.name === 'project_context' ? overview : recall || tool.group !== 'knowledge'))
    .filter(tool => !options.talk?.recordSearch || RECORD_SEARCH.has(tool.name))
    .filter((tool) => !readOnly || !tool.proposal)
    // Do not advertise a tool the recipient/purpose rule would refuse on the first call. The
    // call still rechecks; this only keeps the model from spending a turn on a known refusal.
    .filter((tool) => disclosureFor(original, { recipient: options.recipient, purpose, level: tool.disclosure }).allowed)
    .map((tool) => tool.name);
  if (!names.length) return null;
  const allowedNames = new Set(names);
  let remaining = Math.max(0, Math.floor(policy.maxToolCalls));

  return {
    names,
    call(name: string, input: unknown): string {
      const spec = agentTool(name);
      if (!spec || !allowedNames.has(name)) throw new Error(`${name} is not available for this run`);
      const current = db().task(task.id);
      const permit = current && permitFor(current, { attemptId });
      if (!current || !permit?.ok || !permit.attempt) throw new Error(permit?.reason ?? "the task no longer exists");
      if (!permit.attempt.knowledge) throw new Error("the permission to read organized knowledge was withdrawn");
      if (!permit.attempt.caps.read || !permit.attempt.caps.retrieve || !permit.attempt.caps.cite) throw new Error("the permission to read and cite knowledge was withdrawn");
      if (epoch === 0 || epoch !== memoryEpoch()) throw new Error("memory changed before the call; request fresh evidence");
      if (cancelled()) throw new Error("the run was cancelled");
      if (!flag("retrieval.unified")) throw new Error("the unified memory service is off");
      if (remaining <= 0) throw new Error(`the run used its ${policy.maxToolCalls} tool calls`);
      remaining -= 1;
      const grant = grantForTask(current);
      if (permissionDigest(grant) !== digest || grant.device !== original.device || current.meta.actorScope !== task.meta.actorScope ||
          current.meta.parallel !== task.meta.parallel || current.meta.projectBound !== task.meta.projectBound ||
          current.meta.projectId !== task.meta.projectId || current.meta.projectLabel !== task.meta.projectLabel) throw new Error("memory permission changed during the run");
      if (recall !== undefined) grant.talkRecall = recall;
      const scopes = new Set(permit.attempt.scopes);
      grant.scopes = grant.scopes.filter((scope) => scopes.has(scope));
      for (const cap of Object.keys(grant.caps) as (keyof typeof grant.caps)[]) grant.caps[cap] &&= permit.attempt.caps[cap];
      if (spec.roles.length && !spec.roles.includes(grant.role)) throw new Error(`${grant.role} may not use ${name}`);
      // The tool's own disclosure level is checked inside the service where the actual source is
      // known. This early check catches the case where the whole tool group is wrong for the run.
      const disclosure = disclosureFor(grant, { recipient: options.recipient, purpose, level: spec.disclosure });
      if (!disclosure.allowed) throw new Error(disclosure.reason ?? "this recipient may not use that tool");
      if (options.recipient === "stdio" && name.startsWith("knowledge_")) {
        grant.scopes = grant.scopes.filter(scope => purpose !== "question" && scope.startsWith("proj:"));
      }
      const invoked = invokeAgentTool(name, input, { taskId: task.id, attemptId, grant, recipient: options.recipient, purpose,
        excludeTrace: options.talk ? permit.attempt.traceId : null });
      if (epoch !== memoryEpoch()) throw new Error("memory changed during the call; request fresh evidence");
      // Positional formulas are valid only for the exact note version whose
      // field order was supplied to the worker. Never apply it to a namesake.
      if ((name==='memory_search' || name==='memory_find') && options.talk?.noteLayout) {
        const query=(input as {query:string}).query.trim();
        const {hits}=invoked.result as {hits:{kind:string;id:string;version:number;title:string;key?:string}[]};
        const matches=hits.filter(hit=>hit.kind==='note' && (hit.title===query || hit.key===query));
        if (matches.length!==1 || `${matches[0]!.id}@v${matches[0]!.version}`!==options.talk.noteLayout)
          throw Error('The expected note layout is unavailable.');
      }
      // Ordinary search captures its hits inside retrieve(). Composite views may include
      // edges, historical rows and decisions, so require the same revision on resume.
      if (name === "memory_recall" || name === "wiki_read") {
        const row = invoked.result as { id: string; version: number };
        captureToolRead({ kind: name === "wiki_read" ? "wiki" : "note", id: row.id, version: String(row.version) });
      } else if (name === "memory_read") {
        const row = invoked.result as { kind?: "note" | "wiki" | "source"; id: string; version?: number | string };
        const kind = row.kind === "wiki" || row.kind === "source" ? row.kind : "note";
        if (row.id && row.version !== undefined) captureToolRead({ kind, id: row.id, version: String(row.version) });
      } else if (name === "memory_find") {
        for (const hit of (invoked.result as { hits: { kind: "message" | "note" | "wiki" | "source"; id: string; at?: number; version?: number | string }[] }).hits) {
          const ver = hit.kind === "message" ? (hit.at ?? hit.version) : hit.version;
          if (hit.id && ver !== undefined) captureToolRead({ kind: hit.kind, id: hit.id.replace(/^thread:/, ""), version: String(ver) });
        }
      } else if (name.startsWith("source_")) {
        // A source result names the version it was built from. A later source update invalidates
        // a session that quoted it, even when the change did not touch the knowledge graph epoch.
        const row = invoked.result as { id?: string; version?: string; sources?: { id: string; version: string }[] };
        if (name === "source_search") {
          for (const hit of row.sources ?? []) captureToolRead({ kind: "source", id: hit.id, version: hit.version });
        } else if (row.id && row.version) {
          captureToolRead({ kind: "source", id: row.id, version: row.version });
        }
      } else if (name==='wiki_search') {
        for(const page of (invoked.result as {pages:{id:string;version:number}[]}).pages) {
          captureToolRead({kind:'wiki',id:page.id,version:String(page.version)});
        }
      } else if (name==='memory_search') {
        for(const hit of (invoked.result as {hits:{kind:'message'|'note';id:string;at:number;version?:number}[]}).hits){
          captureToolRead({kind:hit.kind,id:hit.id.replace(/^thread:/,''),version:String(hit.kind==='message' ? hit.at : hit.version)});
        }
      } else if (!spec.proposal) {
        captureToolRead({ kind: "memory-epoch", id: name, version: String(epoch) });
      }
      return JSON.stringify({
        ok: true,
        tool: name,
        egress: { recipient: options.recipient, harness: options.harnessId, purpose },
        level: invoked.level,
        result: invoked.result,
      });
    },
  };
}
