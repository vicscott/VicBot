import { humanizeSourcePaths } from "../references";
import { sanitizeDeliveredText, type SanitizeOptions } from "../answer/presentation";

/**
 * The text a person reads for a task report.
 *
 * It is the same cleaner the client uses for an expanded answer: protocol residue, verdict phrases,
 * internal ids and paths and budget lines are removed, while fenced code and an explicit protocol
 * quotation survive when the request was about them.
 */
export function deliveredReportText(text: string | null, options: SanitizeOptions = {}): string {
  return humanizeSourcePaths(sanitizeDeliveredText(text ?? "", options)).replace(/\n{3,}/g, "\n\n").trim();
}

/** Cuts at a paragraph or line break when one is close, so markdown is not split mid-block. */
export function shortReport(text: string | null, n = 700, options: SanitizeOptions = {}): string {
  const t = deliveredReportText(text, options);
  if (t.length <= n) return t;
  const cut = Math.max(t.lastIndexOf("\n\n", n), t.lastIndexOf("\n", n));
  return (cut > n * 0.5 ? t.slice(0, cut) : t.slice(0, n - 1)).trimEnd() + "…";
}
