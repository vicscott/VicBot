/**
 * Shared transport and SSE stream-corruption classification.
 *
 * Upstream model gateways (including HTTP/2 proxies and SSE relays) can sever a streaming
 * response mid-reply after HTTP 200, leaving truncated JSON or an abrupt EOF. Those failures
 * must never be treated as a valid partial answer or verdict, and must be distinguished from
 * deterministic auth, permission or quota refusals.
 */

const NON_RETRYABLE_AUTH_OR_QUOTA =
  /\b(?:401|402|403)\b|permission[_ ]?(?:denied|error)|authentication[_ ]?error|payment required|billing[_ ]?hard[_ ]?limit|insufficient[_ ]?quota|credit balance is too low|refus(?:ed|al)|unauthorized|invalid[_ -]?api[_ -]?key|quota/i;

const STREAM_BROKEN_PATTERN =
  /malformed server-sent event JSON|invalid SSE|the model stream contained invalid JSON|the model proxy returned invalid JSON|connection lost mid-reply|stream error:\s*stream ID \d+;\s*INTERNAL_ERROR|received from peer|unexpected EOF|ERR_STREAM_PREMATURE_CLOSE|premature close|stream ended (?:unexpectedly|before completion)|socket hang up|\bECONNRESET\b/i;

const TRANSIENT_PROVIDER_PATTERN =
  /\b(?:502|503|504)\b|upstream_unavailable|service unavailable|bad gateway|gateway timeout/i;

/** True when a provider/harness diagnostic indicates a severed or corrupted SSE/HTTP stream. */
export function isStreamBrokenError(detail: string | null | undefined): boolean {
  if (!detail) return false;
  if (NON_RETRYABLE_AUTH_OR_QUOTA.test(detail)) return false;
  return STREAM_BROKEN_PATTERN.test(detail);
}

/** True when a diagnostic indicates a transient upstream gateway/provider outage. */
export function isTransientProviderError(detail: string | null | undefined): boolean {
  if (!detail) return false;
  if (NON_RETRYABLE_AUTH_OR_QUOTA.test(detail)) return false;
  return TRANSIENT_PROVIDER_PATTERN.test(detail);
}
