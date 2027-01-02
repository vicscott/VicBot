import type { Effort, Route, Trust, VEvent } from "../types";

export type ServeRole = "worker" | "verify" | "chair" | "tune" | "plan";

export interface ServeRule {
  route?: Route;
  effort?: Effort;
  role?: ServeRole;
}

export interface Manifest {
  id: string;
  name: string;
  protocol: string;
  entry: { kind: "in-process"; module: string; cmd: string[] } | { kind: "stdio"; cmd: string[] };
  probe: string[];
  capabilities: {
    approvals: boolean;
    steering: boolean;
    resume: "cursor" | "none";
    effort: string[];
    sandbox: string[];
    images: boolean;
    /** How the stable context reaches the model: an appended system prompt, or a preamble in the prompt. */
    system: "append" | "preamble";
    /** Has a web search tool the adapter can turn on. */
    web: boolean;
    /**
     * The adapter accepts a provider/model choice (`RunSpec.model`). A harness that declares none
     * keeps choosing its own default; VicBot must report that rather than claim the choice applied.
     */
    model?: boolean;
    /**
     * The runtime implements the host `tool_request` / `tool_result` exchange. Without this
     * declaration a knowledge-only run is reduced to no tools: the host cannot know whether an
     * external plugin honors `policy.tools: "knowledge"` or would silently expose its own toolset.
     */
    hostTools?: boolean;
    /**
     * Whether one usage event is one model request.
     *
     * A count of usage messages is not a count of requests: a CLI that aggregates a whole turn into one
     * usage message, or that emits usage per assistant message while a turn makes several requests,
     * would produce a number that looks measured and is not. `per-request` is a promise the adapter
     * makes; anything else leaves the count unknown, which is the honest answer.
     */
    usage?: "per-request" | "per-run" | "none";
  };
  routes: Route[];
  /** Ordered rules; the first harness (by rank) with a matching rule serves the request. */
  serves: ServeRule[];
  roles: ServeRole[];
  rank: number;
  cost: "subscription" | "api" | "free";
  /** Test-only harnesses load only when named in VICBOT_HARNESSES. */
  test?: boolean;
}

/** Decided by engine/policy.ts; adapters only translate it into flags. */
export interface HarnessPolicy {
  /** Engine-enforced worker role. Missing on historical policies and diagnostics. */
  confinedRole?: 'host'|'researcher'|'reviewer'|'coder'|'operator';
  trust: Trust;
  sandbox: "read-only" | "workspace-write" | "danger-full-access";
  /**
   * `knowledge` is the restricted Q&A mode: only host-executed memory tools, no filesystem,
   * session-store or database inspection. It is read-only by definition.
   */
  /** The direct Talk host may add the explicitly granted service namespace for this message. */
  connectedTalk?: true;
  tools: "none" | "read" | "knowledge" | "edit" | "all";
  approvals: "never";
  modelDecision?: import('../bots/model-manager').Decision;
  thinking: "low" | "medium" | "high";
  network: boolean;
  /** Turn on the harness's web search tool. */
  web: boolean;
  maxToolCalls: number;
  maxMinutes: number;
  /** The run's share of the root budget, in dollars. Enforced from usage events. */
  maxCost: number;
}

export interface RunSpec {
  /** Local SDK boundary only. No text or provider payload leaves the worker. */
  onCacheWrite?: (tokens: number) => void;
  onPromptProfile?: (profile: import('./prompt-profile').PromptProfile) => void;
  onPromptCheck?: (state: 'matched' | 'different' | 'unknown', summarySha256?: string) => void;
  /** Bound the native history of continued, read-only Talk sessions. */
  requireHistory?: boolean;
  compactChat?: boolean;
  /** Host Plan C direct Talk turn: skip coding-agent default boilerplate and keep system prompt minimal & cacheable. */
  hostDirect?: boolean;
  images?: { type: "image"; data: string; mimeType: string }[];
  runId: string;
  cwd: string;
  /** Stable context for harnesses that take an appended system prompt; null for preamble harnesses. */
  system: string | null;
  prompt: string;
  policy: HarnessPolicy;
  resume: string | null;
  sessionDir: string;
  /** Per-run environment additions, such as a task-scoped browser grant. */
  env?: Record<string, string>;
  /**
   * The model this run was asked to use, when a model-capable harness was chosen. Absent keeps the
   * harness's own default, which is what every run did before model selection existed.
   */
  model?: { provider: string | null; id: string } | null;
  /**
   * The run is a knowledge question. The engine sets this from `knowledgeOnlyTask(task)`; the
   * adapter must not expose filesystem or session tools, and must not resume an earlier session
   * that could contain private file history.
   */
  knowledgeOnly?: boolean;
  /**
   * A task-scoped memory service the host executes. The adapter lists these names and forwards each
   * request; the callback is the authority for the task's grant and cannot be widened by the worker.
   */
  /** Host-only browser token. This field is never serialized into the Pi worker spec. */
  fallbackToken?: string;
  hostTools?: HostToolBridge;
  /** Private Pi SDK negotiation. No capabilities in the public stdio protocol. */
  piGateway?: {
    script: boolean;
    host?: boolean;
    noteLayout?: boolean;
    privateRead?():void;
    accepted?(readers:readonly string[]):void;
    current(): boolean;
    capture?(callId:string, work:()=>string|Promise<string>):Promise<string>;
  };
  /**
   * The legacy single query callback. It remains for adapters and tests written before the unified
   * memory service; a run with `hostTools` uses that instead.
   */
  knowledgeQuery?: (query: string) => string;
}

/**
 * The host side of an agent tool call. A bridge may be synchronous (the in-process Pi adapter runs
 * its work inside one event loop turn) or asynchronous (a stdio adapter may await it); adapters
 * await the result uniformly.
 */
export interface HostToolBridge {
  names: string[];
  call(name: string, input: unknown, context?: { script: boolean; current: () => boolean }): string | Promise<string>;
}

export interface HarnessRun {
  events: AsyncIterable<VEvent>;
  steer?(text: string): void;
  answer?(id: string, allow: boolean): void;
  sessionId(): string | null;
  kill(): void;
}

export interface Adapter {
  manifest: Manifest;
  spawn(spec: RunSpec): HarnessRun;
}
