import {hostReaders,SCRIPT_NAME} from './pi-contract';
import type { HarnessPolicy, RunSpec } from "./types";
import type { VEvent } from "../types";

/**
 * The private wire between VicBot and its Pi SDK worker.
 *
 * The worker is first-party code, but the parent still parses every line as untrusted input: a
 * crashed or replaced worker must not be able to inject a malformed event into the executor. The
 * protocol carries the run, its tool policy and the host tools the run may ask it to execute. It
 * never carries provider credentials: those belong to the worker's isolated Pi agent directory.
 */

export interface PiWireSpec {
  requireHistory?: boolean;
  compactChat?: boolean;
  hostDirect?: boolean;
  images?: RunSpec["images"];
  runId: string;
  cwd: string;
  system: string | null;
  prompt: string;
  policy: HarnessPolicy;
  resume: string | null;
  sessionDir: string;
  /** True only when the host supplied a task-scoped memory bridge and the run has tools. */
  knowledge: boolean;
  /** The host tool names this run may expose. `knowledge` alone is the legacy single query. */
  tools?: string[];
  /** v2 requires a complete directory acknowledgement before sending a prompt. */
  gateway?: {version:2; readers:string[]; host?:true; noteLayout?:true};
  /** A provider/model the host resolved; absent keeps Pi's configured default. */
  model?: { provider: string | null; id: string } | null;
}

/** The built-in tool sets Pi can expose. Host tools are appended, never substituted for a broad set. */
export const PI_READ_TOOL_NAMES = ["read", "ls", "grep", "find"] as const;
export const PI_EDIT_TOOL_NAMES = ["read", "bash", "edit", "write", "ls", "grep", "find"] as const;
export const PI_KNOWLEDGE_TOOL = "knowledge_query";

/** The host tool names a wire field asks for. Boolean `true` is the legacy single query. */
export function hostToolNames(knowledge: boolean | readonly string[]): string[] {
  if (Array.isArray(knowledge)) return [...new Set(knowledge.filter((name): name is string => typeof name === "string" && !!name.trim()))].slice(0, 64);
  return knowledge ? [PI_KNOWLEDGE_TOOL] : [];
}

/**
 * The exact tool allowlist for one Pi run. A knowledge-only policy never inherits the read or edit
 * sets: it is the host tools when the host granted them, and no tools otherwise.
 */
export function piToolNames(tools: HarnessPolicy["tools"], knowledge: boolean | readonly string[]): string[] {
  if (tools === "none") return [];
  const host = hostToolNames(knowledge);
  if (tools === "knowledge") return host;
  const base = [...(tools === "read" ? PI_READ_TOOL_NAMES : PI_EDIT_TOOL_NAMES)];
  return [...base, ...host.filter((name) => !(base as string[]).includes(name))];
}

function validNames(names:unknown):names is string[] {
  return Array.isArray(names) && names.length<=72 && names.every(n=>typeof n==='string' && /^[A-Za-z][A-Za-z0-9_]{0,79}$/.test(n)) && new Set(names).size===names.length;
}
export function sameNames(a:string[]|undefined,b:string[]) {
  return validNames(a) && validNames(b) && a.length===b.length && a.every(n=>b.includes(n));
}
function workerDirectory(names:string[],policy:HarnessPolicy){
  const granted=names.filter(n=>n!=='ego_read' && (!n.startsWith('plugins__') || policy.tools==='read') && (policy.web || !['web_search','extract','paper_search','paper_metadata','paper_read','fetch_content'].includes(n)) &&
    (policy.tools!=='knowledge'||!['plugin_read','web_search','extract','paper_search','paper_metadata','paper_read','fetch_content'].includes(n)));
  if((policy.tools==='edit'||policy.tools==='all') && (policy.trust==='read'||policy.sandbox==='read-only'))return [];
  return piToolNames(policy.tools,granted);
}
export function validGateway(names:string[], readers:string[], policy:HarnessPolicy,host=false) {
  if(policy.connectedTalk && (!host || policy.tools!=='knowledge' || policy.web || policy.network)) return false;
  return validNames(names) && names.length<=64 && names.every(n=>![...PI_EDIT_TOOL_NAMES as readonly string[],SCRIPT_NAME].includes(n)) &&
    validNames(readers) && sameNames(readers,host ? hostReaders(names,policy) : workerDirectory(names,policy));
}
import { parsePromptProfile, type PromptProfile } from './prompt-profile';
export type PiWorkerMessage =
  | { t: 'cache_write'; tokens: number }
  | { t: 'prompt_profile'; profile: PromptProfile }
  | { t: "ready"; session: string; resumed: boolean; model?: string; recovered?: string; tools?: string[]; gateway?:{version:2;callable:string[];readers:string[]} }
  | { t: 'prompt_check'; state: 'matched' | 'different' | 'unknown'; summarySha256?: string }
  | { t: "event"; event: VEvent }
  | { t: "knowledge_request"; id: string; query: string }
  | { t: "tool_request"; id: string; name: string; input: unknown; callId?:string; parent?:string }
  | { t: "done"; final?: string };

export type PiHostMessage =
  | { t: "start"; spec: PiWireSpec }
  | { t: 'accepted' }
  | { t: "abort" }
  | { t: "steer"; text: string }
  | { t: "knowledge_result"; id: string; ok: true; result: string }
  | { t: "knowledge_result"; id: string; ok: false; error: string }
  | { t: "tool_result"; id: string; ok: true; result: string; state?:string }
  | { t: "tool_result"; id: string; ok: false; error: string };

/** The maximum a single protocol line may carry. The parent stops reading a line past this. */
export const PI_PROTOCOL_LINE_MAX_BYTES = 2 * 1024 * 1024;
/** A host tool answer is a tool result, not a document transfer. */
export const PI_KNOWLEDGE_MAX_CHARS = 64 * 1024;
export const PI_TOOL_RESULT_MAX_CHARS = 64 * 1024;
const MAX_PROMPT_CHARS = 2 * 1024 * 1024;

export function wireSpec(spec: RunSpec, knowledge: boolean | readonly string[]): PiWireSpec {
  const tools = spec.policy.tools==='none' ? [] : hostToolNames(knowledge);
  const gateway = spec.policy.tools!=='none' ? {
    version:2 as const, ...(spec.piGateway?.host ? {host:true as const} : {}),
    readers:spec.piGateway?.host ? hostReaders(tools,spec.policy) : workerDirectory(tools,spec.policy),
    ...(spec.piGateway?.noteLayout && tools.includes('memory_search') ? {noteLayout:true as const} : {}),
  } : undefined;
  if(gateway && ((Array.isArray(knowledge) && !sameNames(tools,[...knowledge])) || !validGateway(tools,gateway.readers,spec.policy,!!gateway.host))) throw Error('Invalid Pi tool directory');
  return {
    ...(gateway ? {gateway} : {}),
    runId: spec.runId,
    cwd: spec.cwd,
    system: spec.system,
    prompt: spec.prompt,
    ...(spec.requireHistory ? {requireHistory:true} : {}),
    ...(spec.compactChat ? {compactChat:true} : {}),
    ...(spec.hostDirect ? {hostDirect:true} : {}),
    ...(spec.images ? { images: spec.images } : {}),
    policy: spec.policy,
    resume: spec.resume,
    sessionDir: spec.sessionDir,
    knowledge: tools.length > 0,
    ...(gateway || Array.isArray(knowledge) ? { tools } : {}),
    ...(spec.model ? { model: { provider: spec.model.provider, id: spec.model.id } } : {}),
  };
}

/** One JSON object plus a newline, for the worker's stdin. */
export function line(message: PiHostMessage): string {
  return `${JSON.stringify(message)}\n`;
}

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/**
 * Reads one worker line. Unknown fields are ignored so a protocol minor can add them; a known
 * message with a missing or malformed required field is dropped rather than half-applied.
 */
export function parseWorkerLine(raw: unknown): PiWorkerMessage | null {
  if (!isRecord(raw)) return null;
  switch (raw.t) {
    case "ready": {
      if (typeof raw.session !== "string" || !raw.session) return null;
      if (typeof raw.resumed !== "boolean") return null;
      const model = typeof raw.model === "string" && raw.model ? raw.model.slice(0, 200) : undefined;
      const recovered = typeof raw.recovered === "string" && raw.recovered ? raw.recovered.slice(0, 1000) : undefined;
      const tools = validNames(raw.tools) ? raw.tools : undefined;
      const g=raw.gateway;
      const gateway=isRecord(g) && g.version===2 && validNames(g.callable) && validNames(g.readers)
        ? {version:2 as const,callable:g.callable,readers:g.readers} : undefined;
      return { t: "ready", ...(gateway ? {gateway} : {}), session: raw.session.slice(0, 200), resumed: raw.resumed, ...(model ? { model } : {}), ...(recovered ? { recovered } : {}), ...(tools ? { tools } : {}) };
    }
    case 'cache_write': return typeof raw.tokens === 'number' && Number.isSafeInteger(raw.tokens) && raw.tokens >= 0 ? {t:'cache_write',tokens:raw.tokens} : null;
    case 'prompt_profile': {
      const profile = parsePromptProfile(raw.profile);
      return profile ? { t: 'prompt_profile', profile } : null;
    }
    case 'prompt_check': {
      const digest = raw.summarySha256;
      if (digest !== undefined && (raw.state !== 'matched' || typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest))) return null;
      return raw.state === 'matched' || raw.state === 'different' || raw.state === 'unknown'
        ? {t:'prompt_check',state:raw.state,...(digest ? {summarySha256:digest} : {})} : null;
    }
    case "event":
      if (!isRecord(raw.event) || typeof raw.event.kind !== "string") return null;
      return { t: "event", event: raw.event as unknown as VEvent };
    case "knowledge_request": {
      if (typeof raw.id !== "string" || !raw.id || raw.id.length > 64) return null;
      if (typeof raw.query !== "string" || !raw.query.trim() || raw.query.length > 16_000) return null;
      return { t: "knowledge_request", id: raw.id, query: raw.query };
    }
    case "tool_request": {
      if (typeof raw.id !== "string" || !raw.id || raw.id.length > 64) return null;
      if (typeof raw.name !== "string" || !raw.name || raw.name.length > 80) return null;
      if (raw.input !== undefined && (raw.input === null || typeof raw.input !== "object" || Array.isArray(raw.input))) return null;
      const {callId,parent}=raw;
      if(callId!==undefined && (typeof callId!=='string'||!callId||callId.length>256)) return null;
      if(parent!==undefined && (typeof parent!=='string'||!parent||parent.length>256||!callId)) return null;
      return { t: "tool_request", id: raw.id, name: raw.name, input: raw.input ?? {}, ...(callId?{callId}:{}), ...(parent?{parent}:{}) };
    }
    case "done":
      return { t: "done", ...(typeof raw.final === "string" && raw.final ? { final: raw.final.slice(0, PI_PROTOCOL_LINE_MAX_BYTES) } : {}) };
    default:
      return null;
  }
}

/**
 * A start message is validated before it reaches a worker: a prompt is bounded, and a policy that
 * says "no tools" cannot be widened anywhere in the chain.
 */
export function parseStart(raw: unknown): PiWireSpec | null {
  if (!isRecord(raw) || raw.t !== "start" || !isRecord(raw.spec)) return null;
  const s = raw.spec;
  if (typeof s.runId !== "string" || !s.runId) return null;
  if (typeof s.cwd !== "string" || !s.cwd) return null;
  if (s.system !== null && typeof s.system !== "string") return null;
  if (typeof s.prompt !== "string" || !s.prompt || s.prompt.length > MAX_PROMPT_CHARS) return null;
  if (s.resume !== null && typeof s.resume !== "string") return null;
  if (typeof s.sessionDir !== "string" || !s.sessionDir) return null;
  if (s.requireHistory !== undefined && (typeof s.requireHistory !== 'boolean' || (s.requireHistory && !s.resume))) return null;
  if (s.compactChat !== undefined && typeof s.compactChat !== 'boolean') return null;
  if (s.hostDirect !== undefined && typeof s.hostDirect !== 'boolean') return null;
  if (!isRecord(s.policy)) return null;
  if (s.policy.tools !== "none" && s.policy.tools !== "read" && s.policy.tools !== "knowledge" && s.policy.tools !== "edit" && s.policy.tools !== "all") return null;
  if (s.tools !== undefined && (!Array.isArray(s.tools) || !s.tools.every((name) => typeof name === "string" && name.length > 0 && name.length <= 80))) return null;
  if (s.model !== undefined && s.model !== null) {
    if (!isRecord(s.model)) return null;
    const provider = s.model.provider;
    const id = s.model.id;
    if (provider !== null && (typeof provider !== "string" || !provider || provider.length > 64 || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(provider))) return null;
    if (typeof id !== "string" || !id || id.length > 160) return null;
  }
  const images = s.images;
  if (images !== undefined && (s.policy.tools !== "none" || s.resume !== null || !Array.isArray(images) || !images.length || images.length > 10 ||
    !images.every(i => isRecord(i) && i.type === "image" && typeof i.mimeType === "string" && /^image\/(jpeg|png|webp)$/.test(i.mimeType) && typeof i.data === "string" && /^[A-Za-z0-9+/]+={0,2}$/.test(i.data)) ||
    images.reduce((n, i) => n + i.data.length, 0) > 16 * 1024 * 1024)) return null;
  const tools = Array.isArray(s.tools) ? [...new Set((s.tools as string[]).slice(0, 64))] : undefined;
  const g=s.gateway;
  if(s.policy.tools!=='none' && !g)return null;
  if (isRecord(g) && g.noteLayout!==undefined && (g.noteLayout!==true || !Array.isArray(g.readers) || !g.readers.includes('memory_search'))) return null;
  if (g!==undefined && (!isRecord(g)||g.version!==2||!validNames(s.tools)||!validNames(g.readers)||s.policy.tools==='none'||!validGateway(s.tools,g.readers,s.policy as unknown as HarnessPolicy,g.host===true))) return null;
  const knowledge = s.policy.tools !== "none" && (tools ? tools.length > 0 : s.knowledge === true);
  const model = isRecord(s.model)
    ? { provider: s.model.provider === null ? null : (s.model.provider as string), id: s.model.id as string }
    : undefined;
  return {
    runId: s.runId,
    cwd: s.cwd,
    system: s.system as string | null,
    prompt: s.prompt,
    ...(s.requireHistory ? {requireHistory:true} : {}),
    ...(s.compactChat ? {compactChat:true} : {}),
    ...(s.hostDirect ? {hostDirect:true} : {}),
    ...(images ? { images } : {}),
    policy: s.policy as unknown as HarnessPolicy,
    resume: s.resume as string | null,
    sessionDir: s.sessionDir,
    knowledge,
    ...(tools ? { tools } : {}),
    ...(g ? {gateway:{version:2 as const,...(g.host===true?{host:true as const}:{}),readers:g.readers as string[],...(g.noteLayout===true?{noteLayout:true as const}:{})}} : {}),
    ...(model ? { model } : {}),
  };
}

/** Text fields are clipped before they become transcript rows; a worker is still a separate process. */
export function clip(value: unknown, max: number): string {
  const text = typeof value === "string" ? value : value === undefined ? "" : JSON.stringify(value);
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}
