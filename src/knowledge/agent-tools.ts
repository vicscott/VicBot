import type { RoleScope } from "../context/scope";
import type { DisclosureLevel } from "../context/scope";

/**
 * The tool surface an agent sees for the Memory Service.
 *
 * Definitions live apart from the host calls so the Pi worker can describe a tool before it asks the
 * host to run it, and so a docs page and a test read the same list. They are not permissions: every
 * call is checked again against the task, the attempt and the grant.
 */

export type AgentToolGroup = "memory" | "knowledge" | "source" | "wiki" | "project";

export type AgentToolParamType = "string" | "number" | "boolean" | "array" | "object";

export interface AgentToolParam {
  name: string;
  type: AgentToolParamType;
  description: string;
  required?: boolean;
  /** Clamp applied by the host before the value reaches a service. */
  maxLength?: number;
  min?: number;
  max?: number;
  enum?: readonly string[];
  items?: "string" | "object";
}

export interface AgentToolSpec {
  name: string;
  group: AgentToolGroup;
  description: string;
  /** One line for the worker's prompt snippet. */
  snippet: string;
  params: readonly AgentToolParam[];
  /** Roles the architecture permits to call it. A child is refused before this list is consulted. */
  roles: readonly RoleScope[];
  /** What the result may reveal to an external recipient. */
  disclosure: DisclosureLevel;
  /** A tool that creates a candidate does not write authoritative memory. */
  proposal?: boolean;
}

const KNOWLEDGE_ROLES: readonly RoleScope[] = ['host','researcher','coder'];
const ORGANIZE_ROLES: readonly RoleScope[] = ['coder'];

export const AGENT_TOOLS: readonly AgentToolSpec[] = [
  {
    name: "memory_search",
    group: "memory",
    description: "Search authorized long-term notes and the record for a subject. Returns ids, versions, provenance, a bounded excerpt and why each hit matched. Use memory_recall for the full body.",
    snippet: "memory_search: find authorized notes and records, with ids and why they matched",
    params: [
      { name: "query", type: "string", description: "Subject words, a name, or a quoted phrase.", required: true, maxLength: 512 },
      { name: "intent", type: "string", description: "Use current (default) for saved notes including exact titles. Use history, decision or topic to change ranking. Verbatim searches messages only and excludes all notes.", enum: ["current", "history", "decision", "topic", "verbatim"] },
      { name: "limit", type: "number", description: "Hits to return, 1 to 20.", min: 1, max: 20 },
    ],
    roles: KNOWLEDGE_ROLES,
    disclosure: "project",
  },
  {
    name: "memory_recall",
    group: "memory",
    description: "Read one authorized long-term note by its id, with its version, provenance and recall state. This is the authoritative body, not a summary.",
    snippet: "memory_recall: read one authorized note in full by id",
    params: [{ name: "id", type: "string", description: "The note id returned by memory_search.", required: true, maxLength: 120 }],
    roles: KNOWLEDGE_ROLES,
    disclosure: "private",
  },
  {
    name: "memory_history",
    group: "memory",
    description: "Read a note's revision history and the activity that produced it. Returns record ids and locators; raw revision bodies are omitted for an external recipient.",
    snippet: "memory_history: revisions and source activity for one authorized note",
    params: [
      { name: "id", type: "string", description: "The note id.", required: true, maxLength: 120 },
      { name: "limit", type: "number", description: "Entries to return, 1 to 50.", min: 1, max: 50 },
    ],
    roles: KNOWLEDGE_ROLES,
    disclosure: "project",
  },
  {
    name: "memory_propose",
    group: "memory",
    description: "Propose a long-term memory candidate. It enters the person's review inbox and is not recalled until the person accepts it. Give the exact source and keep one-turn logistics out of it.",
    snippet: "memory_propose: submit a durable memory candidate for the person to review",
    params: [
      { name: "text", type: "string", description: "The candidate, stated as a fact with its condition.", required: true, maxLength: 2000 },
      { name: "key", type: "string", description: "A stable short key; the host derives one when omitted.", maxLength: 120 },
      { name: "subject", type: "string", description: "The subject the note is about.", maxLength: 120 },
      { name: "area", type: "string", description: "research, life or general.", enum: ["research", "life", "general"] },
      { name: "visibility", type: "string", description: "project or global. Defaults to the task's project.", enum: ["project", "global"] },
      { name: "sourceRef", type: "string", description: "A message row, saved source or task id the claim comes from.", maxLength: 300 },
    ],
    roles: ORGANIZE_ROLES,
    disclosure: "proposal",
    proposal: true,
  },
  {
    name: "memory_propose_correction",
    group: "memory",
    description: "Propose replacing the body of an existing note. The old version stays in history, the expected version is checked, and the person accepts or rejects the correction. Never submit a correction to your own proposal as an approval.",
    snippet: "memory_propose_correction: suggest a versioned correction for the person to review",
    params: [
      { name: "id", type: "string", description: "The note id being corrected.", required: true, maxLength: 120 },
      { name: "text", type: "string", description: "The corrected body.", required: true, maxLength: 2000 },
      { name: "expectedVersion", type: "number", description: "The note version read before proposing.", required: true, min: 1 },
      { name: "sourceRef", type: "string", description: "The record that supports the correction.", maxLength: 300 },
    ],
    roles: ORGANIZE_ROLES,
    disclosure: "proposal",
    proposal: true,
  },
  {
    name: "memory_candidates",
    group: "memory",
    description: "List pending memory candidates and knowledge proposals for review. Reading the list neither accepts a candidate nor grants access to anything it names.",
    snippet: "memory_candidates: list pending memory and wiki proposals for review",
    params: [{ name: "limit", type: "number", description: "Entries to return, 1 to 50.", min: 1, max: 50 }],
    roles: ORGANIZE_ROLES,
    disclosure: "project",
    proposal: true,
  },
  {
    name: "memory_review_candidate",
    group: "memory",
    description: "Record an independent review recommendation for a candidate proposed by another task. It does not accept, reject, apply or unlock the candidate; the person still decides.",
    snippet: "memory_review_candidate: recommend accept or reject, never approve",
    params: [
      { name: "id", type: "string", description: "The candidate id.", required: true, maxLength: 120 },
      { name: "recommendation", type: "string", description: "accept or reject.", required: true, enum: ["accept", "reject"] },
      { name: "note", type: "string", description: "Why, and what still needs checking.", maxLength: 1000 },
    ],
    roles: ORGANIZE_ROLES,
    disclosure: "proposal",
    proposal: true,
  },
  {
    name: "knowledge_query",
    group: "knowledge",
    description: "Query the local knowledge graph within the task's grant. Returns deduplicated objects, one- and two-hop relations and why each path matched. Authorization is checked at every hop.",
    snippet: "knowledge_query: bounded KAG query with per-hop authorization",
    params: [
      { name: "query", type: "string", description: "A question or subject.", required: true, maxLength: 512 },
      { name: "intent", type: "string", description: "current, history or decision.", enum: ["current", "history", "decision", "topic", "verbatim"] },
      { name: "hops", type: "number", description: "1 or 2.", min: 1, max: 2 },
      { name: "limit", type: "number", description: "Objects to return, 1 to 20.", min: 1, max: 20 },
    ],
    roles: KNOWLEDGE_ROLES,
    disclosure: "shared",
  },
  {
    name: "knowledge_relations",
    group: "knowledge",
    description: "List the direct, authorized neighbours of one knowledge object. A relation whose edge, target or evidence is unreadable is omitted entirely.",
    snippet: "knowledge_relations: direct authorized neighbours of one object",
    params: [
      { name: "id", type: "string", description: "The node id.", required: true, maxLength: 120 },
      { name: "limit", type: "number", description: "Relations to return, 1 to 50.", min: 1, max: 50 },
    ],
    roles: KNOWLEDGE_ROLES,
    disclosure: "shared",
  },
  {
    name: "knowledge_timeline",
    group: "knowledge",
    description: "Put authorized objects, relations and revision events in time order. Use it for what changed, when it was recorded and which version was valid.",
    snippet: "knowledge_timeline: dated objects, relations and revisions",
    params: [
      { name: "query", type: "string", description: "Subject words, or omit with id.", maxLength: 512 },
      { name: "id", type: "string", description: "One node id to place on the timeline.", maxLength: 120 },
      { name: "history", type: "boolean", description: "Include revision events for the matched objects." },
      { name: "limit", type: "number", description: "Entries to return, 1 to 50.", min: 1, max: 50 },
    ],
    roles: KNOWLEDGE_ROLES,
    disclosure: "shared",
  },
  {
    name: "knowledge_evidence",
    group: "knowledge",
    description: "Read the evidence behind one node or edge. The source version is rechecked before the locator is returned; a stale source is reported, not quoted.",
    snippet: "knowledge_evidence: evidence locators, with the source version rechecked",
    params: [
      { name: "kind", type: "string", description: "node or edge.", required: true, enum: ["node", "edge"] },
      { name: "id", type: "string", description: "The object id.", required: true, maxLength: 120 },
    ],
    roles: KNOWLEDGE_ROLES,
    disclosure: "shared",
  },
  {
    name: "source_search",
    group: "source",
    description: "Search saved sources the grant can read. Returns library ids, versions, DOI and venue, a bounded source excerpt, and whether WeChat text or paper evidence is available. The person's own note is not searched or returned.",
    snippet: "source_search: find authorized saved sources, with ids, DOI and bounded excerpts",
    params: [
      { name: "query", type: "string", description: "Subject words, a title, a DOI, a public URL, or a library id.", required: true, maxLength: 512 },
      { name: "kind", type: "string", description: "all, wechat or paper. wechat also matches a WeChat article that links a paper.", enum: ["all", "wechat", "paper"] },
      { name: "limit", type: "number", description: "Hits to return, 1 to 20.", min: 1, max: 20 },
    ],
    roles: KNOWLEDGE_ROLES,
    disclosure: "project",
  },
  {
    name: "source_get",
    group: "source",
    description: "Read one authorized saved source by library id: DOI and other identifiers, bibliographic metadata, the stored abstract, bounded reading summary, and which text parts are available. It never returns a local path or a signed URL. Use source_read for the bounded body.",
    snippet: "source_get: one saved source with DOI, abstract, provenance and text availability",
    params: [{ name: "id", type: "string", description: "The library id returned by source_search.", required: true, maxLength: 120 }],
    roles: KNOWLEDGE_ROLES,
    disclosure: "project",
  },
  {
    name: "source_metadata",
    group: "source",
    description: "Read only the bibliographic metadata of one authorized saved source: DOI, PMID, arXiv, title, authors, venue, year and article byline. It does not return an abstract, body text or the person's note.",
    snippet: "source_metadata: DOI and bibliographic fields for one saved source",
    params: [{ name: "id", type: "string", description: "The library id.", required: true, maxLength: 120 }],
    roles: KNOWLEDGE_ROLES,
    disclosure: "project",
  },
  {
    name: "source_read",
    group: "source",
    description: "Read a bounded part of one authorized saved source. WeChat article text and paper evidence are kept separate; a paper-only page is marked as page text, an abstract as abstract, and evidence excerpts by their ids. It never exposes a filesystem path.",
    snippet: "source_read: bounded WeChat text or paper evidence, with the part named",
    params: [
      { name: "id", type: "string", description: "The library id.", required: true, maxLength: 120 },
      { name: "part", type: "string", description: "auto, wechat or paper. auto reads both parts of a WeChat article that links a paper.", enum: ["auto", "wechat", "paper"] },
      { name: "maxChars", type: "number", description: "Maximum characters across all returned parts, 500 to 16000.", min: 500, max: 16000 },
    ],
    roles: KNOWLEDGE_ROLES,
    disclosure: "project",
  },
  {
    name: "source_evidence",
    group: "source",
    description: "Read exact bounded excerpts from one authorized saved source. Each excerpt keeps its stable evidence id and section so a claim can be checked against the passage; a WeChat passage is labelled separately from paper evidence.",
    snippet: "source_evidence: exact evidence excerpts with stable ids and sections",
    params: [
      { name: "id", type: "string", description: "The library id.", required: true, maxLength: 120 },
      { name: "evidenceId", type: "string", description: "One evidence id, when only that passage is needed.", maxLength: 80 },
      { name: "limit", type: "number", description: "Excerpts to return, 1 to 40.", min: 1, max: 40 },
    ],
    roles: KNOWLEDGE_ROLES,
    disclosure: "project",
  },
  {
    name: "source_history",
    group: "source",
    description: "Read one authorized saved source's lifecycle: save and update times, reachability check, metadata and reading generation, and the source version. Recall state is shown only to the local Pi worker, never to an external agent.",
    snippet: "source_history: saved-source lifecycle and version, without revision bodies",
    params: [
      { name: "id", type: "string", description: "The library id.", required: true, maxLength: 120 },
      { name: "limit", type: "number", description: "Events to return, 1 to 50.", min: 1, max: 50 },
    ],
    roles: KNOWLEDGE_ROLES,
    disclosure: "project",
  },
  {
    name: "source_availability",
    group: "source",
    description: "Check what one authorized saved source actually offers before reading: bibliographic metadata, stored abstract, WeChat article text, paper page text, paper evidence excerpts, reading status and version. It returns counts and flags, not bodies.",
    snippet: "source_availability: metadata, abstract, WeChat and paper text availability",
    params: [{ name: "id", type: "string", description: "The library id.", required: true, maxLength: 120 }],
    roles: KNOWLEDGE_ROLES,
    disclosure: "project",
  },
  {
    name: "wiki_search",
    group: "wiki",
    description: "Search wiki pages the grant can read. Returns the page, its version, scope, date and whether a person edited it.",
    snippet: "wiki_search: authorized wiki pages",
    params: [
      { name: "query", type: "string", description: "Subject words.", required: true, maxLength: 512 },
      { name: "limit", type: "number", description: "Pages to return, 1 to 20.", min: 1, max: 20 },
    ],
    roles: KNOWLEDGE_ROLES,
    disclosure: "shared",
  },
  {
    name: "wiki_read",
    group: "wiki",
    description: "Read one authorized wiki page by id, or by kind and slug, with its sources, version and revision reason.",
    snippet: "wiki_read: one authorized page with sources and version",
    params: [
      { name: "id", type: "string", description: "Page id, for example wiki:topics:example.", maxLength: 200 },
      { name: "kind", type: "string", description: "me, projects, topics, papers or ideas.", enum: ["me", "projects", "topics", "papers", "ideas"] },
      { name: "slug", type: "string", description: "The page slug when id is omitted.", maxLength: 200 },
    ],
    roles: KNOWLEDGE_ROLES,
    disclosure: "shared",
  },
  {
    name: "wiki_propose",
    group: "wiki",
    description: "Propose a wiki page or a new version of one. The proposal waits for human review and does not write the page; a hand-edited page is a conflict, not an overwrite.",
    snippet: "wiki_propose: submit a sourced page proposal for human review",
    params: [
      { name: "kind", type: "string", description: "me, projects, topics, papers or ideas.", required: true, enum: ["me", "projects", "topics", "papers", "ideas"] },
      { name: "title", type: "string", description: "Page title.", required: true, maxLength: 160 },
      { name: "body", type: "string", description: "The page body. Cite what it rests on.", required: true, maxLength: 12000 },
      { name: "sources", type: "array", description: "Source refs: [{kind, id, version}]. At least one is required.", required: true, items: "object" },
      { name: "scope", type: "string", description: "A scope this task holds.", maxLength: 120 },
      { name: "project", type: "string", description: "Project label or id.", maxLength: 120 },
      { name: "expectedVersion", type: "number", description: "The version read before proposing.", min: 1 },
    ],
    roles: ORGANIZE_ROLES,
    disclosure: "proposal",
    proposal: true,
  },
  {
    name: "project_context",
    group: "project",
    description: "Read the current project: scope, recent conversations, confirmed decisions, note and page counts. It does not return note bodies or another project's records.",
    snippet: "project_context: current project scope, recent work and decisions",
    params: [{ name: "limit", type: "number", description: "Recent conversations and decisions, 1 to 20.", min: 1, max: 20 }],
    roles: KNOWLEDGE_ROLES,
    disclosure: "project",
  },
  {
    name: "memory_find",
    group: "memory",
    description: "Unified ADR-22 memory search across authorized notes, messages, wiki pages and saved sources. Returns bounded hits with canonical memoryId, version, ref and incomplete/gap flags.",
    snippet: "memory_find: unified authorized search across notes, messages, wiki and sources",
    params: [
      { name: "query", type: "string", description: "Subject words, a name, or a quoted phrase.", required: true, maxLength: 512 },
      { name: "kind", type: "string", description: "all, note, message, wiki or source.", enum: ["all", "note", "message", "wiki", "source"] },
      { name: "intent", type: "string", description: "current, history, decision, topic or verbatim.", enum: ["current", "history", "decision", "topic", "verbatim"] },
      { name: "limit", type: "number", description: "Hits to return, 1 to 20.", min: 1, max: 20 },
    ],
    roles: KNOWLEDGE_ROLES,
    disclosure: "project",
  },
  {
    name: "memory_read",
    group: "memory",
    description: "Unified ADR-22/24 versioned read of one authorized memory object (note, wiki or source). Checks expected version when given and returns canonical memoryId, version, digest and effective revision metadata.",
    snippet: "memory_read: versioned read of one authorized note, wiki page or source",
    params: [
      { name: "id", type: "string", description: "The object id returned by memory_find or memory_search.", required: true, maxLength: 200 },
      { name: "kind", type: "string", description: "note, wiki or source. Defaults to note.", enum: ["note", "wiki", "source"] },
      { name: "version", type: "number", description: "Expected version to verify; refuses silent version drift.", min: 1 },
      { name: "asOfRecordedAt", type: "number", description: "Optional bitemporal transaction timestamp (ms) for historical lookup.", min: 0 },
      { name: "asOfValidAt", type: "number", description: "Optional bitemporal fact-validity timestamp (ms).", min: 0 },
    ],
    roles: KNOWLEDGE_ROLES,
    disclosure: "private",
  },
  {
    name: "memory_verify",
    group: "memory",
    description: "Verify ADR-25 dependency freshness for a versioned result ref (e.g. artifact:id@v1) or inspect the effective version state of an authorized memory object.",
    snippet: "memory_verify: verify transitive dependency freshness or effective version state",
    params: [
      { name: "resultRef", type: "string", description: "Versioned result ref (<kind>:<id>@v<n>) to verify recursively.", maxLength: 240 },
      { name: "kind", type: "string", description: "note, wiki or source when checking one object's effective head.", enum: ["note", "wiki", "source"] },
      { name: "id", type: "string", description: "Authorized object id when resultRef is omitted.", maxLength: 200 },
      { name: "asOfRecordedAt", type: "number", description: "Optional bitemporal transaction timestamp (ms).", min: 0 },
      { name: "asOfValidAt", type: "number", description: "Optional bitemporal fact-validity timestamp (ms).", min: 0 },
    ],
    roles: KNOWLEDGE_ROLES,
    disclosure: "project",
  },
  {
    name: "memory_write",
    group: "memory",
    description: "Unified ADR-22 write proposal for a new durable memory candidate. Enters human review inbox; never overwrites an existing object.",
    snippet: "memory_write: submit a new durable memory candidate for human review",
    params: [
      { name: "text", type: "string", description: "The candidate fact and its scope/condition.", required: true, maxLength: 2000 },
      { name: "key", type: "string", description: "A stable short key.", maxLength: 120 },
      { name: "subject", type: "string", description: "The subject the note is about.", maxLength: 120 },
      { name: "area", type: "string", description: "research, life or general.", enum: ["research", "life", "general"] },
      { name: "visibility", type: "string", description: "project or global.", enum: ["project", "global"] },
      { name: "sourceRef", type: "string", description: "Supporting message row, source or task id.", maxLength: 300 },
    ],
    roles: ORGANIZE_ROLES,
    disclosure: "proposal",
    proposal: true,
  },
  {
    name: "memory_edit",
    group: "memory",
    description: "Unified ADR-22 versioned edit proposal for an existing authorized memory note. Requires expectedVersion and enters human review.",
    snippet: "memory_edit: submit a versioned correction proposal for human review",
    params: [
      { name: "id", type: "string", description: "The note id being corrected.", required: true, maxLength: 120 },
      { name: "text", type: "string", description: "The corrected body.", required: true, maxLength: 2000 },
      { name: "expectedVersion", type: "number", description: "The note version read before proposing.", required: true, min: 1 },
      { name: "sourceRef", type: "string", description: "The supporting source record.", maxLength: 300 },
    ],
    roles: ORGANIZE_ROLES,
    disclosure: "proposal",
    proposal: true,
  },
] as const;

export function agentTool(name: string): AgentToolSpec | undefined {
  return AGENT_TOOLS.find((tool) => tool.name === name);
}

/** The tools a role may see. The host checks the role again at execution; this is the advertised set. */
export function toolsForRole(role: RoleScope): AgentToolSpec[] {
  return AGENT_TOOLS.filter((tool) => tool.roles.includes(role));
}
