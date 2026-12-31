import type { SemanticFailureReason } from "../semantics/types";
import type { ThreadRow } from '../types';

// Only the explicit, unaccepted correction can block publication this way.
export function clarificationReason(taskId:string,row:ThreadRow|null):string|null {
  if (row?.taskId!==taskId || row.author!=='person' || row.kind!=='say' || row.delivery==='suppressed' ||
      row.frame?.taskId!==taskId || row.frame.unappliedChange!=='clarify' || row.frame.noteId) return null;
  return /\p{Script=Han}/u.test(row.text) ? '最新更正还需澄清。请说明要改的内容和适用范围，确认后再交付。' : 'The latest correction needs clarification. Specify what changes and its scope before delivery.';
}

export const REQUIREMENT_BINDING_FAILURE = 'Host input quotes or calculation dependencies do not match the current source.';

// Keep the persisted diagnostic stable. Only a complete engine record identifies a failure.
export function requirementExtractionError(code: SemanticFailureReason): string {
  return `Requirement extraction unavailable (${code}).`;
}

const outcomes = {
  "invalid-request": "execution_failed",
  "invalid-output": "execution_failed",
  "unknown-id": "execution_failed",
  "provider-unavailable": "execution_failed",
  "provider-failed": "execution_failed",
  "timeout": "execution_failed",
  "budget": "paused",
  "authorization": "paused",
  "cancelled": "paused",
} as const satisfies Record<SemanticFailureReason, "execution_failed" | "paused">;

const codes = Object.keys(outcomes) as SemanticFailureReason[];
const errors = new Map(codes.map(code => [requirementExtractionError(code), { code, outcome: outcomes[code] }]));

// The caller still has to verify the planning boundary, authority and input
// revision. A pause for authorization or budget is never a read retry.
export function retryableRequirementRead(reason: string | null | undefined): boolean {
  return !!reason && (reason === 'Cannot establish a complete, source-bound requirements list.' ||
    requirementExtractionFailure(reason)?.outcome === 'execution_failed');
}

export function requirementExtractionFailure(reason: string) {
  if (reason === REQUIREMENT_BINDING_FAILURE) return {code:'invalid-output', outcome:'execution_failed'} as const;
  return errors.get(reason);
}
