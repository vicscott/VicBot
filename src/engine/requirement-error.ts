import type { SemanticFailureReason } from "../semantics/types";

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

export function requirementExtractionFailure(reason: string) {
  if (reason === REQUIREMENT_BINDING_FAILURE) return {code:'invalid-output', outcome:'execution_failed'} as const;
  return errors.get(reason);
}
