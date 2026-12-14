import { onUiPrefsChange, t } from "./i18n";
import type { UsagePeriod, UsageRequestRow, UsageRequestsView, UsageTotals, UsageView } from "../src/types";

/**
 * Usage: what was spent, and the runs that spent it.
 *
 * Two tabs, because the two questions are different. **Overview** answers "how much, and where did it
 * go" — today against all recorded time, the daily guard, and the conversations that cost the most.
 * **Requests** answers "for what": one row per run, over a window the reader picks, filterable, and
 * exportable, so a total can always be unpacked into the rows that made it.
 *
 * Deliberate limits, inherited from the daemon: nothing here is estimated. A harness that reports no
 * usage is counted but contributes no numbers, and a harness that reports tokens without dollars
 * leaves the cost a lower bound. Those facts are shown as labels, not smoothed over.
 */

type MakeElement = <K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string) => HTMLElementTagNameMap[K];
type Api = <T>(path: string, body?: unknown) => Promise<T>;

const el = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T | null;

const PERIODS: UsagePeriod[] = ["day", "week", "month", "all"];
const PERIOD_KEY: Record<UsagePeriod, string> = {
  day: "usagePeriodDay",
  week: "usagePeriodWeek",
  month: "usagePeriodMonth",
  all: "usagePeriodAll",
};

export const usd = (n: number): string => (n === 0 ? "$0" : n >= 1 ? `$${n.toFixed(2)}` : `$${n.toFixed(4)}`);
/**
 * Token counts in the unit a reader can hold. A host that has run for months reaches the millions,
 * and `52176.1k` is a number nobody converts in their head.
 */
const compact = (n: number): string =>
  n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n);

/** A run's length, in the units a reader compares: seconds under a minute, then minutes, then hours. */
function duration(ms: number | null): string {
  if (ms === null) return t("usageRunning");
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, "0")}s`;
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m`;
}

function stamp(ts: number): string {
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/**
 * What an outcome sounds like. This is not a judgement about the work: `pass` and `rework` both mean
 * the run finished, while `auth`, `budget` and `limit` mean it was cut short by something outside
 * the task. The tone only decides a colour.
 */
function tone(outcome: string | null, running: boolean): "ok" | "warn" | "idle" {
  if (running) return "idle";
  if (!outcome) return "idle";
  if (outcome === "pass" || outcome === "rework" || outcome === "human" || outcome === "handoff") return "ok";
  if (outcome === "cancelled" || outcome === "stopped") return "idle";
  return "warn";
}



/** The per-run honesty labels: incomplete cost, rejected values, a run still going. */
function rowLabels(row: UsageRequestRow): string[] {
  const out: string[] = [];
  if (row.running) out.push(t("usageRunning"));
  if (row.costReported === "none") out.push(t("usageNoDollars"));
  if (row.costReported === "unknown") out.push(t("usageLegacyCost"));
  if (row.reported === "none") out.push(t("usageNoUsage"));
  if (row.reported === "unknown") out.push(t("usageLegacy"));
  if (row.partial) out.push(t("usagePartial"));
  return out;
}

/**
 * A dollar figure, with a floor when part of it is unknown. "$0" next to "4 runs with unknown cost"
 * reads as "these runs were free", which is the one thing the record cannot say.
 */
function costValue(totals: UsageTotals): string {
  return totals.costUnknownRuns && totals.cost === 0 ? t("usageWindowCostFloor") : usd(totals.cost);
}

function tokenMeta(totals: UsageTotals): string {
  return `${compact(totals.input)} in · ${compact(totals.output)} out · ${compact(totals.cacheRead)} ${t("usageCached")}`;
}

/**
 * The warnings the daemon's own numbers require. They are kept as separate lines rather than one
 * paragraph so a reader can see which gap applies: not reported, legacy, partly rejected, in flight.
 */
export function usageWarnings(v: UsageView, h: MakeElement): HTMLElement[] {
  const out: HTMLElement[] = [];
  const a = v.allTime;
  if (v.running) out.push(h("p", "hint", t("usageWarnRunning", { n: String(v.running) })));
  if (a.unreportedRuns) out.push(h("p", "hint", t("usageWarnUnreported", { n: String(a.unreportedRuns) })));
  if (a.unknownRuns) out.push(h("p", "hint", t("usageWarnLegacy", { n: String(a.unknownRuns) })));
  if (a.partialRuns) out.push(h("p", "hint", t("usageWarnPartial", { n: String(a.partialRuns) })));
  if (a.costUnknownRuns) out.push(h("p", "hint", t("usageWarnNoCost", { n: String(a.costUnknownRuns) })));
  if (v.truncated) out.push(h("p", "hint", t("usageWarnTruncated", { n: v.runLimit.toLocaleString() })));
  if (v.rootsTruncated) out.push(h("p", "hint", t("usageWarnRoots", { n: String(v.byRoot.length), total: String(v.roots) })));
  return out;
}

export interface UsageDeps {
  h: MakeElement;
  api: Api;
  onOpenConversation?: (taskId: string) => void;
}

export function initUsage(deps: UsageDeps): { open(): Promise<void>; refresh(): Promise<void> } {
  const { h, api, onOpenConversation } = deps;
  const dialog = el<HTMLDialogElement>("usage");
  const guardHost = el("usage-guard");
  const overviewCards = el("usage-cards");
  const overviewBody = el("usage-overview-body");
  const requestCards = el("usage-request-cards");
  const tableHost = el("usage-table");
  const moreBtn = el<HTMLButtonElement>("usage-more");
  const footNote = el("usage-requests-note");
  const search = el<HTMLInputElement>("usage-q");
  const harnessSelect = el<HTMLSelectElement>("usage-harness");
  const outcomeSelect = el<HTMLSelectElement>("usage-outcome");
  const exportBtn = el<HTMLButtonElement>("usage-export");
  const closeBtn = el<HTMLButtonElement>("usage-close");
  const msg = el("usage-msg");

  /** One number with its label and the gap it carries. Every card is the same shape on purpose. */
  function card(title: string, value: string, meta: string, bad = false): HTMLElement {
    const box = h("div", bad ? "usage-card bad" : "usage-card");
    box.append(h("span", "usage-card-title", title), h("b", "usage-card-value", value), h("span", "usage-card-meta", meta));
    return box;
  }

  let tab: "overview" | "requests" = "overview";
  let overview: UsageView | null = null;
  let requests: UsageRequestsView | null = null;
  let rows: UsageRequestRow[] = [];
  let period: UsagePeriod = "day";
  let offset = 0;
  let busy = false;

  function setTab(next: "overview" | "requests"): void {
    tab = next;
    for (const button of document.querySelectorAll<HTMLButtonElement>("[data-usage-tab]")) {
      const active = button.dataset.usageTab === next;
      button.setAttribute("aria-pressed", String(active));
      button.classList.toggle("ghost", !active);
    }
    const overviewPane = el("usage-overview");
    const requestsPane = el("usage-requests");
    if (overviewPane) overviewPane.hidden = next !== "overview";
    if (requestsPane) requestsPane.hidden = next !== "requests";
  }

  // ── overview ────────────────────────────────────────────────────────────

  function renderGuard(v: UsageView): void {
    if (!guardHost) return;
    guardHost.replaceChildren();
    const cap = v.cap;
    if (cap.problem) {
      guardHost.append(h("p", "error", t("usageCapBroken", { problem: cap.problem })));
      return;
    }
    if (cap.limitUsd === null) {
      guardHost.append(h("p", "hint", t("usageCapOff")));
      return;
    }
    const bar = h("div", "usage-guard-bar");
    const fill = h("div", cap.reached ? "usage-guard-fill reached" : "usage-guard-fill");
    const share = cap.limitUsd > 0 ? Math.min(1, cap.spentUsd / cap.limitUsd) : 1;
    fill.style.width = `${Math.round(share * 100)}%`;
    bar.append(fill);
    const reset = new Date(cap.resetsAt).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
    const line = h(
      "p",
      cap.reached ? "usage-guard-line reached" : "usage-guard-line",
      cap.reached
        ? t("usageCapReached", { spent: usd(cap.spentUsd), limit: usd(cap.limitUsd), at: reset })
        : t("usageCapLeft", { left: usd(cap.remainingUsd ?? 0), limit: usd(cap.limitUsd), spent: usd(cap.spentUsd), at: reset }),
    );
    const parts: HTMLElement[] = [h("h4", "", t("usageCapTitle")), line, bar];
    // Holds are budget ceilings, not bills. Saying so is the difference between a guard and a lie.
    if (cap.heldUsd || cap.reservedUsd) {
      parts.push(h("p", "hint", t("usageCapHolds", { held: usd(cap.heldUsd), n: String(cap.costUnknownRuns), reserved: usd(cap.reservedUsd) })));
    }
    if (cap.truncated) parts.push(h("p", "hint", t("usageCapTruncated")));
    guardHost.append(...parts);
  }

  function renderOverview(): void {
    const v = overview;
    if (!v) return;
    if (overviewCards) {
      overviewCards.replaceChildren(
        card(t("usageToday"), costValue(v.today), `${tokenMeta(v.today)} · ${t("usageRuns", { n: String(v.today.runs) })}`),
        card(t("usageAllTime"), costValue(v.allTime), `${tokenMeta(v.allTime)} · ${t("usageRuns", { n: String(v.allTime.runs) })}`),
        card(t("usageConversations"), String(v.roots), t("usageRunsTotal", { n: String(v.allTime.runs) })),
      );
    }
    renderGuard(v);
    if (!overviewBody) return;
    const parts: HTMLElement[] = [];
    // The caveats sit directly under the numbers they qualify: a reader who saw "$2.41" should learn
    // what that figure leaves out before reading the list of conversations that produced it.
    for (const line of usageWarnings(v, h)) parts.push(line);
    parts.push(h("h4", "usage-sec-title", t("usageByConversation")));
    if (!v.byRoot.length) parts.push(h("p", "hint", t("usageNoRuns")));
    else {
      const ul = h("ul", "usage-roots");
      for (const r of v.byRoot) {
        const li = h("li", "usage-root");
        const main = h("button", "usage-root-main") as HTMLButtonElement;
        main.type = "button";
        const head = h("span", "usage-root-head");
        head.append(h("b", "usage-root-title", r.title));
        main.append(head);
        const bits = [`${t("usageRuns", { n: String(r.runs) })}`, `${compact(r.input + r.output)} ${t("usageTokens")}`];
        if (r.costUnknownRuns) bits.push(t("usageCostUnknownN", { n: String(r.costUnknownRuns) }));
        if (r.unreportedRuns) bits.push(t("usageUnreportedN", { n: String(r.unreportedRuns) }));
        if (r.partialRuns) bits.push(t("usagePartialN", { n: String(r.partialRuns) }));
        main.append(h("span", "usage-root-meta", bits.join(" · ")));
        main.onclick = () => openConversation(r.rootId);
        li.append(main, h("span", "usage-root-cost", usd(r.cost)));
        ul.append(li);
      }
      parts.push(ul);
    }
    overviewBody.replaceChildren(...parts);
    if (msg) {
      msg.textContent = t("usageBasisOverview");
      // The daemon's own wording stays one hover away for a support question; the page itself speaks
      // the reader's language.
      msg.title = v.basis;
    }
  }

  // ── requests ────────────────────────────────────────────────────────────

  function filterValue(): string {
    const params = new URLSearchParams();
    params.set("period", period);
    const q = search?.value.trim() ?? "";
    if (q) params.set("q", q);
    const harness = harnessSelect?.value ?? "";
    if (harness) params.set("harness", harness);
    const outcome = outcomeSelect?.value ?? "";
    if (outcome) params.set("outcome", outcome);
    return params.toString();
  }

  function renderFilters(v: UsageRequestsView): void {
    // The filter lists come from the window, so they only offer what exists. Rebuilding them keeps
    // the chosen value when it survives; a value that vanished from the window is dropped.
    if (harnessSelect) {
      const chosen = harnessSelect.value;
      harnessSelect.replaceChildren(new Option(t("usageAnyHarness"), ""));
      for (const harness of v.harnesses) harnessSelect.append(new Option(harness, harness));
      harnessSelect.value = v.harnesses.includes(chosen) ? chosen : "";
    }
    if (outcomeSelect) {
      const chosen = outcomeSelect.value;
      outcomeSelect.replaceChildren(new Option(t("usageAnyOutcome"), ""));
      for (const o of v.outcomes) outcomeSelect.append(new Option(`${o.value} · ${o.n}`, o.value));
      outcomeSelect.value = v.outcomes.some((o) => o.value === chosen) ? chosen : "";
    }
  }

  function renderRequests(): void {
    const v = requests;
    if (!v) return;
    renderFilters(v);
    if (requestCards) {
      requestCards.replaceChildren(
        // A window whose harnesses report no dollars has a cost of "$0" and a cost of "at least $0".
        // Naming which, on the card itself, keeps the headline from reading as a total.
        card(
          t("usageWindowCost"),
          costValue(v.totals),
          v.totals.costUnknownRuns
            ? `${tokenMeta(v.totals)} · ${t("usageCostUnknownN", { n: String(v.totals.costUnknownRuns) })}`
            : tokenMeta(v.totals),
        ),
        card(t("usageWindowRuns"), String(v.totals.runs), v.running ? t("usageRunningN", { n: String(v.running) }) : t("usageWindowCompleted")),
        card(
          t("usageWindowVerdict"),
          String(v.outcomes.find((o) => o.value === "pass")?.n ?? 0),
          t("usageWindowVerdictMeta"),
        ),
        card(t("usageWindowUnknown"), String(v.totals.costUnknownRuns), t("usageWindowUnknownMeta"), v.totals.costUnknownRuns > 0),
      );
    }
    if (!tableHost) return;
    if (!rows.length) {
      const empty = h("p", "hint", v.total ? t("usageNoMatch") : t("usageNoRunsWindow"));
      tableHost.replaceChildren(empty);
    } else {
      const head = h("div", "usage-thead");
      head.append(
        h("span", "usage-th time", t("usageColTime")),
        h("span", "usage-th conv", t("usageColConversation")),
        h("span", "usage-th engine", t("usageColEngine")),
        h("span", "usage-th tokens", t("usageColTokens")),
        h("span", "usage-th cost", t("usageColCost")),
        h("span", "usage-th len", t("usageColLength")),
        h("span", "usage-th state", t("usageColState")),
      );
      const body = h("div", "usage-tbody");
      for (const row of rows) {
        const line = h("div", "usage-tr");
        const conv = h("span", "usage-td conv");
        const title = h("button", "usage-conv", row.title) as HTMLButtonElement;
        title.type = "button";
        title.onclick = (event) => {
          event.stopPropagation();
          openConversation(row.rootId);
        };
        conv.append(title);
        const state = h("span", `usage-state ${tone(row.outcome, row.running)}`, row.running ? t("usageRunning") : row.outcome ?? t("usageNoOutcome"));
        // The labels that make the row honest hang on the state chip, where a reader looks first.
        const labels = rowLabels(row);
        if (labels.length) state.title = labels.join(" · ");
        const stateCell = h("span", "usage-td state");
        stateCell.append(state);
        line.append(
          h("span", "usage-td time", stamp(row.endedAt ?? row.startedAt)),
          conv,
          h("span", "usage-td engine", row.model ? `${row.harness} · ${row.model}` : row.harness),
          h("span", "usage-td tokens", `${compact(row.usage.input)} / ${compact(row.usage.output)} / ${compact(row.usage.cacheRead)}`),
          h("span", "usage-td cost", row.costReported === "reported" ? usd(row.usage.cost) : row.costReported === "none" ? t("usageNoDollars") : t("usageLegacyCost")),
          h("span", "usage-td len", duration(row.ms)),
          stateCell,
        );
        line.onclick = () => openConversation(row.rootId);
        body.append(line);
      }
      tableHost.replaceChildren(head, body);
    }
    if (footNote) {
      footNote.textContent = t("usageShowing", { n: String(rows.length), total: String(v.matched), all: String(v.total) });
    }
    if (moreBtn) {
      const more = rows.length < v.matched;
      moreBtn.hidden = !more;
      moreBtn.disabled = busy;
      moreBtn.textContent = t("usageShowMore", { n: String(Math.min(v.limit, v.matched - rows.length)) });
    }
    if (msg) {
      msg.textContent = t("usageBasisRequests");
      msg.title = v.basis;
    }
  }

  async function loadRequests(fresh: boolean): Promise<void> {
    if (busy) return;
    busy = true;
    if (moreBtn) moreBtn.disabled = true;
    if (fresh) {
      offset = 0;
      rows = [];
      if (tableHost) tableHost.replaceChildren(h("p", "hint", t("usageLoading")));
    }
    try {
      const query = filterValue();
      const page = await api<UsageRequestsView>(`/v1/usage/requests?${query}&offset=${offset}`);
      requests = page;
      rows = fresh ? page.rows : [...rows, ...page.rows];
      offset = rows.length;
      renderRequests();
    } catch (err) {
      if (tableHost) tableHost.replaceChildren(h("p", "error", (err as Error).message));
    } finally {
      busy = false;
      renderRequests();
    }
  }

  function csv(): string {
    const quota = (v: string | number | null): string => {
      const s = v === null ? "" : String(v);
      return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const head = ["time", "conversation", "harness", "model", "purpose", "effort", "outcome", "input", "output", "cache_read", "cost", "cost_reported", "ms", "run_id"];
    const lines = [head.join(",")];
    for (const row of rows) {
      lines.push(
        [
          new Date(row.endedAt ?? row.startedAt).toISOString(),
          row.title,
          row.harness,
          row.model ?? "",
          row.purpose,
          row.effort,
          row.outcome ?? "",
          row.usage.input,
          row.usage.output,
          row.usage.cacheRead,
          row.costReported === "reported" ? row.usage.cost : "",
          row.costReported,
          row.ms ?? "",
          row.id,
        ]
          .map(quota)
          .join(","),
      );
    }
    return lines.join("\n");
  }

  function openConversation(taskId: string): void {
    if (!onOpenConversation) return;
    dialog?.close();
    onOpenConversation(taskId);
  }

  // ── wiring ──────────────────────────────────────────────────────────────

  for (const button of document.querySelectorAll<HTMLButtonElement>("[data-usage-tab]")) {
    button.onclick = () => {
      const next = button.dataset.usageTab === "requests" ? "requests" : "overview";
      setTab(next);
      // Re-read on arrival: a run may have ended since the tab was last looked at.
      if (next === "requests") void loadRequests(true);
    };
  }

  const periodHost = el("usage-period");

  /** The period buttons are built here, so their labels are re-applied when the language changes. */
  function buildPeriods(): void {
    if (!periodHost) return;
    const existing = [...periodHost.querySelectorAll<HTMLButtonElement>("[data-period]")];
    if (existing.length === PERIODS.length) {
      for (const button of existing) button.textContent = t(PERIOD_KEY[button.dataset.period as UsagePeriod]);
      return;
    }
    for (const p of PERIODS) {
      const button = h("button", p === period ? "small" : "small ghost") as HTMLButtonElement;
      button.type = "button";
      button.dataset.period = p;
      button.textContent = t(PERIOD_KEY[p]);
      button.setAttribute("aria-pressed", String(p === period));
      button.onclick = () => {
        period = p;
        for (const other of periodHost.querySelectorAll<HTMLButtonElement>("[data-period]")) {
          const active = other.dataset.period === p;
          other.classList.toggle("ghost", !active);
          other.setAttribute("aria-pressed", String(active));
        }
        void loadRequests(true);
      };
      periodHost.append(button);
    }
  }

  let debounce: ReturnType<typeof setTimeout> | null = null;
  search?.addEventListener("input", () => {
    if (debounce) clearTimeout(debounce);
    debounce = setTimeout(() => void loadRequests(true), 220);
  });
  harnessSelect?.addEventListener("change", () => void loadRequests(true));
  outcomeSelect?.addEventListener("change", () => void loadRequests(true));
  moreBtn?.addEventListener("click", () => void loadRequests(false));

  exportBtn?.addEventListener("click", () => {
    // Built from the rows the table is showing, not by asking again: an export that silently differs
    // from the screen is worse than no export.
    const blob = new Blob([csv()], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `vicbot-usage-${period}-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  });

  if (closeBtn) closeBtn.onclick = () => dialog?.close();

  /** Every string this page owns, re-applied in place: the page is rendered, not re-created. */
  function localize(): void {
    buildPeriods();
    const title = el("usage-title");
    if (title) title.textContent = t("spend");
    for (const button of document.querySelectorAll<HTMLButtonElement>("[data-usage-tab]")) {
      button.textContent = button.dataset.usageTab === "requests" ? t("usageTabRequests") : t("usageTabOverview");
    }
    if (search) {
      search.placeholder = t("usageSearch");
      search.setAttribute("aria-label", t("usageSearch"));
    }
    if (exportBtn) exportBtn.textContent = t("usageExport");
    if (closeBtn) closeBtn.textContent = t("close");
    // The selects' first option is the "no filter" choice, which is a label rather than a value.
    if (harnessSelect?.options[0]) harnessSelect.options[0].text = t("usageAnyHarness");
    if (outcomeSelect?.options[0]) outcomeSelect.options[0].text = t("usageAnyOutcome");
    if (overview) renderOverview();
    if (requests) renderRequests();
  }

  localize();
  onUiPrefsChange(localize);

  async function refresh(): Promise<void> {
    try {
      overview = await api<UsageView>("/v1/usage");
      renderOverview();
    } catch (err) {
      if (msg) msg.textContent = (err as Error).message;
    }
  }

  async function open(): Promise<void> {
    if (dialog && !dialog.open) dialog.showModal();
    setTab(tab);
    if (overviewCards) overviewCards.replaceChildren();
    if (overviewBody) overviewBody.replaceChildren(h("p", "hint", t("usageLoading")));
    if (msg) msg.textContent = "";
    await refresh();
    if (tab === "requests") await loadRequests(true);
  }

  return { open, refresh };
}
