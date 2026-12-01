import type { SystemLogView, SystemView } from "../src/types";

type MakeElement = <K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string) => HTMLElementTagNameMap[K];
type SystemApi = <T>(path: string, body?: unknown) => Promise<T>;

export interface SystemElements {
  statusBtn: HTMLButtonElement;
  system: HTMLDialogElement;
  systemBody: HTMLElement;
  systemMsg: HTMLElement;
  systemRefresh: HTMLButtonElement;
  systemClose: HTMLButtonElement;
}

export interface SystemDeps {
  els: SystemElements;
  state: { meta: { you: { scope: string } } | null };
  api: SystemApi;
  h: MakeElement;
  panelErrorText: (err: unknown) => string;
  section: (title: string, ...children: (HTMLElement | null)[]) => HTMLElement;
  list: (items: (string | HTMLElement)[], cls?: string) => HTMLElement;
  usd: (n: number) => string;
}

function bytesText(n: number | null): string {
  if (n === null) return "unknown";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} kB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

export function initSystem({ els, state, api, h, panelErrorText, section, list, usd }: SystemDeps): void {
  function systemHarnessNode(x: SystemView["harness"][number]): HTMLElement {
    const li = h("li", "lib-item");
    const head = h("div", "lib-head");
    head.append(h("span", "lib-title", x.name || x.id), h("span", "lib-meta", x.available ? x.state : `${x.state} · unavailable`));
    li.append(head);
    const bits = [x.id];
    if (x.retryAt) bits.push(`retry ${new Date(x.retryAt).toLocaleTimeString()}`);
    if (x.problem) bits.push(x.problem);
    li.append(h("div", "lib-meta", bits.join(" · ")));
    return li;
  }

  function systemLogNode(e: SystemLogView["entries"][number]): HTMLElement {
    const li = h("li", "lib-item");
    const head = h("div", "lib-head");
    head.append(h("span", "lib-title", e.event), h("span", "lib-meta", `${e.level} · ${new Date(e.ts).toLocaleString()}`));
    li.append(head);
    const details = Object.entries(e.details).map(([key, value]) => `${key}=${value}`).join(" · ");
    if (details) li.append(h("div", "lib-meta", details));
    return li;
  }

  function renderSystem(v: SystemView, logs: SystemLogView | null, logError: string | null): void {
    const parts: HTMLElement[] = [];
    const up = v.uptimeSec < 60 ? `${v.uptimeSec}s` : v.uptimeSec < 3600 ? `${Math.floor(v.uptimeSec / 60)}m` : `${Math.floor(v.uptimeSec / 3600)}h ${Math.floor((v.uptimeSec % 3600) / 60)}m`;
    parts.push(h("p", "", `VicBot ${v.version} · ${v.mode} · ${v.platform}/${v.arch} · pid ${v.pid} · up ${up}`));
    parts.push(h("p", "hint", `Bun ${v.bun} · RSS ${bytesText(v.memory.rss)} · JS heap used ${bytesText(v.memory.heapUsed)}`));
    const c = v.counts;
    parts.push(
      section(
        "Storage",
        h("p", "", `Database ${bytesText(v.storage.databaseBytes)} · WAL ${bytesText(v.storage.walBytes)} · event log ${bytesText(v.storage.logBytes)} (${v.storage.logFiles} file(s))`),
      ),
      section(
        "Records",
        h("p", "", `${c.tasks} task(s) · ${c.openTasks} open · ${c.conversations} conversation(s) · ${c.messages} visible message(s)`),
        h("p", "", `${c.runs} run(s) · ${c.runningRuns} running · ${c.openCards} open card(s)`),
        h("p", "", `${c.watchesArmed} armed watch(es) · ${c.watchesDue} due · ${c.watchDeliveriesPending} pending deliver(ies)`),
        h("p", "", `${c.attachments} attachment(s) (${bytesText(c.attachmentBytes)}) · ${c.library} saved source(s)`),
      ),
      section("Harness", v.harness.length ? list(v.harness.map(systemHarnessNode), "lib-list") : h("p", "hint", "No harness is installed or loaded.")),
    );
    const cap = v.dailyCap;
    const spend =
      cap.limitUsd === null
        ? cap.problem ?? "The daily cap is off. Recorded spend is reported, never estimated."
        : `${usd(cap.spentUsd)} of ${usd(cap.limitUsd)} recorded today · ${cap.reached ? "the guard is reached" : `${usd(Math.max(0, cap.remainingUsd ?? 0))} left`} · resets ${new Date(cap.resetsAt).toLocaleString()}`;
    const capParts = [h("p", cap.reached ? "error" : "", spend)];
    if (cap.costUnknownRuns) capParts.push(h("p", "hint", `${cap.costUnknownRuns} run(s) without a dollar cost hold a conservative ceiling, not an estimate.`));
    if (cap.truncated) capParts.push(h("p", "hint", "The day scan was truncated, so the remaining allowance cannot be verified."));
    parts.push(section("Spend today", ...capParts));
    if (logs) {
      parts.push(
        section(
          logs.exists ? "Recent events" : "Recent events (log file not created yet)",
          ...(logs.entries.length ? [list(logs.entries.map(systemLogNode), "lib-list")] : [h("p", "hint", "No records yet.")]),
          logs.malformed ? h("p", "hint", `${logs.malformed} malformed line(s) were skipped.`) : null,
          logs.truncated ? h("p", "hint", "Older records are not shown.") : null,
        ),
      );
    } else if (logError) parts.push(section("Recent events", h("p", "hint", logError)));
    els.systemBody.replaceChildren(...parts);
    els.systemMsg.textContent = "";
  }

  async function openSystem(): Promise<void> {
    if (!els.system.open) els.system.showModal();
    els.systemBody.replaceChildren(h("p", "hint", "Loading…"));
    els.systemMsg.textContent = "";
    try {
      const view = await api<SystemView>("/v1/system");
      let logs: SystemLogView | null = null;
      let logError: string | null = null;
      if (state.meta?.you.scope === "full") {
        try {
          logs = await api<SystemLogView>("/v1/system/logs?limit=30");
        } catch (err) {
          logError = (err as Error).message;
        }
      }
      renderSystem(view, logs, logError);
    } catch (err) {
      els.systemBody.replaceChildren();
      els.systemMsg.textContent = panelErrorText(err);
    }
  }

  els.statusBtn.onclick = () => void openSystem();
  els.systemRefresh.onclick = () => void openSystem();
  els.systemClose.onclick = () => els.system.close();
}
