import { WorkspaceError } from "./schema";

/**
 * Workspace budgets and object ceilings.
 *
 * These are the protocol's first-version values. Bytes are UTF-8 bytes, and the per-object limit is
 * chosen by the logical kind so a summary cannot spend a whole task's space and an assignment cannot
 * hide a report. Refusing is the correct outcome: the protocol forbids truncating a goal, an
 * acceptance condition, a filename or key evidence to fit.
 */
export const WORKSPACE_LIMITS = {
  rootBytes: 256 * 1024 * 1024,
  tempBytes: 64 * 1024 * 1024,
  assignmentBytes: 8 * 1024,
  briefBytes: 8 * 1024,
  askBytes: 8 * 1024,
  noticeBytes: 4 * 1024,
  answerBytes: 16 * 1024,
  botSummaryBytes: 16 * 1024,
  talkSummaryBytes: 32 * 1024,
  taskStateBytes: 64 * 1024,
  contextIndexBytes: 64 * 1024,
  defaultBytes: 64 * 1024,
  viewChars: 24_000,
  viewItemChars: 6_000,
  maxRefs: 48,
} as const;

const DOMAIN = /^[a-z][a-z0-9-]{0,31}$/u;
const REF = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,180}$/u;

/** Logical names only: an absolute path, a traversal segment or a backslash is refused. */
export function validWorkspaceName(name: string): boolean {
  return REF.test(name) && !name.startsWith("/") && !name.includes("\\") && !name.split("/").includes("..") && !name.includes("\0");
}

export function assertWorkspaceName(domain: string, ref: string): void {
  if (!DOMAIN.test(domain)) throw new WorkspaceError("invalid", `invalid workspace domain ${JSON.stringify(domain)}`);
  if (!validWorkspaceName(ref)) throw new WorkspaceError("invalid", `invalid workspace ref ${JSON.stringify(ref)}`);
}

/** The per-object ceiling for a logical slot. Unknown slots get the largest ordinary limit. */
export function workspaceObjectLimit(domain: string, ref: string): number {
  const key = `${domain}:${ref}`;
  if (key === "task:goal" || key === "task:background" || key === "task:constraints") return WORKSPACE_LIMITS.taskStateBytes;
  if (key === "task:acceptance" || key === "task:brief") return WORKSPACE_LIMITS.taskStateBytes;
  if (domain === "assignment") return WORKSPACE_LIMITS.assignmentBytes;
  if (domain === "bot" && ref === "brief") return WORKSPACE_LIMITS.briefBytes;
  if (domain === "ask") return WORKSPACE_LIMITS.askBytes;
  if (domain === "notice") return WORKSPACE_LIMITS.noticeBytes;
  if (domain === "answer") return WORKSPACE_LIMITS.answerBytes;
  if (domain === "summary" && ref.startsWith("bot")) return WORKSPACE_LIMITS.botSummaryBytes;
  if (domain === "summary" && ref.startsWith("talk")) return WORKSPACE_LIMITS.talkSummaryBytes;
  if (domain === "talk" && ref === "summary") return WORKSPACE_LIMITS.talkSummaryBytes;
  if (domain === "task" && ref === "context") return WORKSPACE_LIMITS.contextIndexBytes;
  return WORKSPACE_LIMITS.defaultBytes;
}

export function bytesOf(value: string | Uint8Array): Uint8Array {
  return typeof value === "string" ? new TextEncoder().encode(value) : value;
}

export function decode(bytes: Uint8Array | Buffer | string | null | undefined): string {
  if (typeof bytes === "string") return bytes;
  if (!bytes) return "";
  return new TextDecoder().decode(bytes);
}
