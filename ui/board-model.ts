import type { Board, Team } from "../src/engine/team";

/**
 * A long-running daemon keeps its server code in memory while Bun rebuilds the page bundle from
 * disk. After an update, a page can therefore be newer than the `/team` answer it receives.
 * Older answers lack newer list fields (for example `packs`), which used to throw while drawing
 * the Board. Default only the lists — never invent a goal or a status.
 */
type Loose<T> = { [K in keyof T]?: T[K] };
type BoardShape = Board & { __malformed?: string[] };

/** Absent fields are version skew; present fields of the wrong type are malformed and reported. */
function list<T>(v: T[] | undefined | null, field: string, bad: string[]): T[] {
  if (v == null) return [];
  if (!Array.isArray(v)) {
    bad.push(field);
    return [];
  }
  return v;
}

export function normalizeTeam(tm: Team): Team {
  const loose = (tm ?? {}) as Loose<Team>;
  const board = (loose.board ?? {}) as Loose<Board>;
  const malformed: string[] = [];
  if (board.truncated != null && typeof board.truncated !== "boolean") malformed.push("truncated");
  const normalized: BoardShape = {
    ...(board as Board),
    bots: list(board.bots, "bots", malformed),
    roster: list(board.roster, "roster", malformed),
    needs: list(board.needs, "needs", malformed),
    truncated: board.truncated === true,
    doneWhen: list(board.doneWhen, "doneWhen", malformed),
    parts: list(board.parts, "parts", malformed),
    findings: list(board.findings, "findings", malformed),
    files: list(board.files, "files", malformed),
    open: list(board.open, "open", malformed),
    checks: list(board.checks, "checks", malformed),
    packs: list(board.packs, "packs", malformed),
    budget: board.budget as Board["budget"],
    __malformed: malformed,
  };
  return {
    ...(tm as Team),
    discussion: list(loose.discussion, "discussion", malformed),
    board: normalized,
  };
}

/** What is wrong with a board we cannot draw, or null when its identity fields are present. */
export function boardProblem(b: Board): string | null {
  const malformed = (b as BoardShape).__malformed;
  if (malformed?.length) return `the daemon sent malformed board data: ${[...new Set(malformed)].join(", ")}`;
  if (typeof b.goal !== "string") return "the daemon did not send a board goal";
  if (typeof b.status !== "string") return "the daemon did not send a board status";
  return null;
}

/**
 * A 404 from the source endpoint is not an empty ledger. Keep the two apart so the Board never
 * turns a missing route into the claim that nothing was read.
 */
export function sourceState(view: { sources: unknown[] } | null, unavailable: boolean): "present" | "empty" | "unavailable" {
  if (view && Array.isArray(view.sources) && view.sources.length) return "present";
  return unavailable ? "unavailable" : "empty";
}

export interface LiveUsage {
  toolCalls: number;
  minutes: number;
  cost: number;
  input: number;
  output: number;
  cacheRead: number;
}

/**
 * Ended runs are already in the task's stored totals; a run in flight is not. Add the live delta
 * for display only, so the drawer and the Board move while a run spends and stop adding it once
 * the server has charged the run.
 */
export function liveTotals(
  task: { used: { toolCalls: number; minutes: number; cost: number }; tokens: number; inputTokens: number; cacheRead: number; cost: number },
  live: LiveUsage | null | undefined,
): { toolCalls: number; minutes: number; cost: number; tokens: number; inputTokens: number; cacheRead: number } {
  return {
    toolCalls: task.used.toolCalls + (live?.toolCalls ?? 0),
    minutes: task.used.minutes + (live?.minutes ?? 0),
    cost: task.cost + (live?.cost ?? 0),
    tokens: task.tokens + (live ? live.input + live.output : 0),
    inputTokens: task.inputTokens + (live?.input ?? 0),
    cacheRead: task.cacheRead + (live?.cacheRead ?? 0),
  };
}
