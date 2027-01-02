import "./workspaces.css";
import { isRelayBase } from "../../../src/connection";
import { current, directory, isNative, switchTo } from "../../core/connection";
import { desktopBridge } from "../../core/desktop";
import { button, h, icon, tr } from "../../core/dom";
import { confirmed, dialog, form } from "../../core/kit";
import { PREFIX, sameSession, summaryOf, WorkspaceError, type Summary, type Workspace } from "../../workspaces";
import { href } from "../../core/router";

const address = (w: Workspace) => (w.base ? new URL(w.base).host : location.host);
const transportKind = (w: Workspace): "local" | "relay" | "lan" =>
  !w.base ? "local" : isRelayBase(w.base) ? "relay" : "lan";
const transportLabel = (w: Workspace) =>
  !w.base
    ? tr("本机", "Local")
    : isRelayBase(w.base)
      ? tr("官方中继", "Official Relay")
      : address(w);
const label = (w: Workspace) =>
  w.alias ||
  w.hostName ||
  (!w.base ? tr("本机", "Local") : isRelayBase(w.base) ? tr("远程主机", "Remote host") : address(w));
const source = (w: Workspace) => [transportLabel(w), w.hostId?.slice(-8), w.device?.slice(-6)].filter(Boolean).join(" · ");
const summaries = new Map<string, Summary | "offline" | "expired">();
const busy = new Set<string>();

export function mobileWorkspaceButton() {
  const active = directory.get(current.id) ?? current;
  const control = button("ws-mobile", "", () => window.dispatchEvent(new Event("vicbot:workspaces")));
  control.ariaLabel = tr("切换工作区", "Switch workspace");
  control.replaceChildren(h("span", "mobile-workspace-name", `${label(active)} ▾`));
  return control;
}

export function savedChoices() {
  const others = directory.list().filter((w) => w.id !== current.id && !w.expired);
  return h("div", "saved-choices", ...others.map((w) => button("", `${label(w)} · ${source(w)}`, () => switchTo(w))));
}

function stateTone(s: ReturnType<typeof summaries.get>): "ok" | "bad" | "warn" | "run" {
  if (!s) return "run";
  if (s === "offline") return "bad";
  if (s === "expired") return "warn";
  return s.pending ? "warn" : "ok";
}

function status(s: ReturnType<typeof summaries.get>) {
  if (!s) return tr("连接中…", "Connecting…");
  if (s === "offline") return tr("离线", "Offline");
  if (s === "expired") return tr("需重新连接", "Reconnect");
  return [
    tr("在线", "Online"),
    s.unread && tr(`${s.unread} 未读`, `${s.unread} unread`),
    s.pending && tr(`${s.pending} 待处理`, `${s.pending} pending`),
    s.running && tr(`${s.running} 运行中`, `${s.running} running`),
  ]
    .filter(Boolean)
    .join(" · ");
}

export function workspaceButton(add: () => void) {
  const dot = h("i", "ws-dot ok");
  const iconWrap = h("span", "ws-icon", icon("operator"));
  const nameEl = h("strong", "ws-name");
  const subEl = h("span", "ws-sub");
  const badgeEl = h("b", "badge ws-badge");
  badgeEl.hidden = true;
  const chevron = h("span", "ws-caret", icon("chevron"));
  const trigger = h(
    "button",
    "workspace-trigger",
    iconWrap,
    h("span", "ws-meta", h("span", "ws-name-row", dot, nameEl), subEl),
    badgeEl,
    chevron,
  );
  trigger.type = "button";
  trigger.onclick = open;

  const list = h("div", "workspace-list");
  let panel: HTMLDialogElement | undefined;

  function refresh() {
    const rows = directory.list();
    let otherAttention = 0;
    for (const w of rows) {
      const s = summaries.get(w.id);
      if (w.id !== current.id && s && typeof s !== "string") otherAttention += s.unread + s.pending;
    }
    const activeRow = directory.get(current.id) ?? current;
    const activeSummary = activeRow.expired ? "expired" : summaries.get(activeRow.id);
    const activeName = label(activeRow);
    const activeTransport = transportLabel(activeRow);

    dot.className = `ws-dot ${stateTone(activeSummary)}`;
    iconWrap.replaceChildren(icon(transportKind(activeRow) === "relay" ? "cloud" : "operator"));
    nameEl.textContent = activeName;
    subEl.textContent = activeTransport;
    badgeEl.hidden = otherAttention <= 0;
    badgeEl.textContent = otherAttention > 99 ? "99+" : String(otherAttention);

    const compactTitle = `${activeName}${otherAttention ? ` · ${otherAttention}` : ""} ▾`;
    trigger.dataset.compactTitle = compactTitle;
    trigger.title = `${activeName} · ${activeTransport}`;
    trigger.ariaLabel = `${tr("切换工作区", "Switch workspace")} · ${compactTitle}`;
    for (const el of document.querySelectorAll(".mobile-workspace-name")) el.textContent = compactTitle;

    if (!panel?.open) return;
    const focused = document.activeElement instanceof HTMLElement ? document.activeElement.dataset.ws : "";
    list.replaceChildren(
      ...rows.map((row) => {
        const s = row.expired ? "expired" : summaries.get(row.id);
        const active = row.id === current.id;
        const kind = transportKind(row);
        const choose = button("ws-select", "", () => {
          panel?.close();
          if (!active) switchTo(row);
          else if (s === "expired") location.reload();
        });
        choose.dataset.ws = row.id;
        choose.setAttribute("aria-current", String(active));

        const badges: HTMLElement[] = [
          h("span", `ws-pill ws-pill-${kind}`, kind === "local" ? tr("本机", "Local") : kind === "relay" ? tr("官方中继", "Relay") : tr("局域网", "LAN")),
        ];
        if (row.pinned) badges.push(h("span", "ws-pill", tr("置顶", "Pinned")));
        if (directory.preferred === row.id) badges.push(h("span", "ws-pill", tr("默认", "Default")));

        const detail = [
          kind === "lan" && label(row) !== address(row) && address(row),
          row.hostId?.slice(-8),
          rows.some((other) => other.id !== row.id && other.hostId === row.hostId) && row.device?.slice(-6),
        ].filter(Boolean);

        choose.title = source(row);
        const rowChildren: HTMLElement[] = [
          h(
            "span",
            "ws-row-head",
            h("i", `ws-dot ${stateTone(s)}`),
            h("strong", "", label(row)),
            ...badges,
          ),
        ];
        if (detail.length) rowChildren.push(h("span", "ws-row-detail", detail.join(" · ")));
        rowChildren.push(h("span", "ws-status", status(s)));
        choose.replaceChildren(...rowChildren);
        const options = button("small", tr("管理", "Manage"), () => manage(row));
        options.dataset.ws = `edit-${row.id}`;
        const jump =
          s && typeof s === "object" && (s.pending || s.unread)
            ? button("small", tr("查看", "View"), () => {
                panel?.close();
                const route = s.conversationId ? href("open", s.conversationId) : href("inbox");
                if (active) location.hash = route;
                else switchTo(row, route);
              })
            : null;
        if (jump) jump.dataset.ws = `jump-${row.id}`;
        return h("div", active ? "ws-row selected" : "ws-row", choose, h("div", "ws-actions", jump, options));
      }),
    );
    if (focused)
      Array.from(list.querySelectorAll<HTMLElement>("button"))
        .find((b) => b.dataset.ws === focused)
        ?.focus({ preventScroll: true });
  }

  function manage(row: Workspace) {
    const close = () => {
      edit.close();
      refresh();
    };
    const edit = dialog(
      tr("管理工作区", "Manage workspace"),
      h("p", "hint ws-management", source(row)),
      form(
        [{ name: "alias", label: tr("别名", "Name"), optional: true, maxLength: 32, value: row.alias }],
        tr("保存", "Save"),
        ({ alias }) => {
          directory.update(row, { alias });
          close();
        },
      ),
      h(
        "div",
        "tools",
        button("", row.pinned ? tr("取消置顶", "Unpin") : tr("置顶", "Pin"), () => {
          directory.update(row, { pinned: !row.pinned });
          close();
        }),
        button("", row.id === directory.preferred ? tr("已设为默认", "Default") : tr("设为默认", "Set default"), () => {
          directory.preferred = row.id;
          close();
        }),
        !isNative && button("", tr("新窗口打开", "Open in new window"), () => switchTo(row, undefined, true)),
        row.base &&
          confirmed("", tr("从此设备移除", "Forget on this device"), tr("确认移除", "Confirm removal"), () => {
            if (!sameSession(row, directory.get(row.id))) return close();
            directory.remove(row.id);
            summaries.delete(row.id);
            if (row.id === current.id) location.replace(location.pathname);
            else close();
          }),
      ),
    );
  }

  function open() {
    if (panel?.open) return;
    const desktop = desktopBridge();
    const homeRow = directory.get("home");
    const returnLocalBtn =
      current.id !== "home" && (homeRow || desktop)
        ? button("", tr("返回本机", "Return to Local"), () => {
            panel?.close();
            if (homeRow) switchTo(homeRow);
            else void desktop?.returnHome();
          })
        : null;
    panel = dialog(
      tr("主机与工作区", "Hosts & Workspaces"),
      list,
      h(
        "div",
        "tools",
        button(
          "primary",
          tr("添加主机 / 扫码连接", "Add host / Scan QR"),
          () => {
            panel?.close();
            add();
          },
          "plus",
        ),
        returnLocalBtn,
        button("", tr("运行状态", "Activity"), () => {
          panel?.close();
          window.dispatchEvent(new Event("vicbot:status-open"));
        }),
      ),
    );
    refresh();
    poll();
  }

  function poll() {
    if (document.hidden) return;
    for (const row of directory.list()) {
      if (busy.has(row.id) || row.expired) continue;
      busy.add(row.id);
      void summaryOf(row)
        .then((s) => {
          const latest = directory.get(row.id);
          if (sameSession(row, latest)) {
            summaries.set(row.id, s);
            if (s.hostName && latest && latest.hostName !== s.hostName) {
              directory.update(latest, { hostName: s.hostName });
              if (row.id === current.id) current.hostName = s.hostName;
            }
          }
        })
        .catch((err) => {
          if (!sameSession(row, directory.get(row.id))) return;
          const expired = err instanceof WorkspaceError && [401, 409].includes(err.status);
          summaries.set(row.id, expired ? "expired" : "offline");
          if (expired) {
            directory.update(row, { credential: null, expired: true });
            if (row.id === current.id) location.reload();
          }
        })
        .finally(() => {
          busy.delete(row.id);
          refresh();
        });
    }
  }

  window.addEventListener("vicbot:workspaces", open);
  window.addEventListener("storage", (event) => {
    if (event.key?.startsWith(PREFIX)) {
      summaries.delete(event.key.slice(PREFIX.length));
      poll();
    }
    refresh();
  });
  window.addEventListener("online", poll);
  document.addEventListener("visibilitychange", poll);
  setInterval(poll, 30000);
  refresh();
  poll();
  return trigger;
}
