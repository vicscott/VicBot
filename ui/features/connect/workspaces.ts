import "./workspaces.css";
import { current, directory, isNative, switchTo } from "../../core/connection";
import { button, h, tr } from "../../core/dom";
import { confirmed, dialog, form } from "../../core/kit";
import { PREFIX, sameSession, summaryOf, WorkspaceError, type Summary, type Workspace } from "../../workspaces";
import { href } from "../../core/router";

const address = (w: Workspace) => (w.base ? new URL(w.base).host : location.host);
const label = (w: Workspace) => w.alias || (w.base ? address(w) : tr("本机", "Local"));
const source = (w: Workspace) => [address(w), w.hostId?.slice(-8), w.device?.slice(-6)].filter(Boolean).join(" · ");
const summaries = new Map<string, Summary | "offline" | "expired">();
const busy = new Set<string>();

export function mobileWorkspaceButton() {
  const source = document.querySelector<HTMLButtonElement>('.workspace-trigger');
  if (!source) return null;
  const control = button('ws-mobile', '', () => window.dispatchEvent(new Event('vicbot:workspaces')));
  control.ariaLabel = tr('切换工作区', 'Switch workspace');
  control.replaceChildren(h('span', 'mobile-workspace-name', source.textContent));
  return control;
}

export function savedChoices() {
  const others = directory.list().filter((w) => w.id !== current.id && !w.expired);
  return h("div", "saved-choices", ...others.map((w) => button("", `${label(w)} · ${source(w)}`, () => switchTo(w))));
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
  const trigger = button("workspace-trigger", "", open);
  const list = h("div", "workspace-list");
  let panel: HTMLDialogElement | undefined;
  function refresh() {
    const rows = directory.list();
    let count = 0;
    for (const w of rows) {
      const s = summaries.get(w.id);
      if (w.id !== current.id && s && typeof s !== "string") count += s.unread + s.pending;
    }
    const title = `${label(directory.get(current.id) ?? current)}${count ? ` · ${count}` : ""} ▾`;
    trigger.textContent = title;
    trigger.ariaLabel = `${tr("切换工作区", "Switch workspace")} · ${title}`;
    for (const el of document.querySelectorAll(".mobile-workspace-name")) el.textContent = title;
    if (!panel?.open) return;
    const focused = document.activeElement instanceof HTMLElement ? document.activeElement.dataset.ws : "";
    list.replaceChildren(
      ...rows.map((row) => {
        const s = row.expired ? "expired" : summaries.get(row.id);
        const active = row.id === current.id;
        const choose = button("ws-select", "", () => {
          panel?.close();
          if (!active) switchTo(row);
          else if (s === "expired") location.reload();
        });
        choose.dataset.ws = row.id;
        choose.setAttribute("aria-current", String(active));
        const detail = [
          label(row) !== address(row) && address(row),
          row.hostId?.slice(-8),
          row.pinned && tr("置顶", "Pinned"),
          directory.preferred === row.id && tr("默认", "Default"),
        ].filter(Boolean);
        if (rows.some((other) => other.id !== row.id && other.hostId === row.hostId)) detail.push(row.device?.slice(-6));
        choose.title = source(row);
        choose.replaceChildren(h("strong", "", label(row)), h("span", "", detail.join(" · ")), h("span", "ws-status", status(s)));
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
    panel = dialog(
      tr("工作区", "Workspaces"),
      list,
      h(
        "div",
        "tools",
        button(
          "primary",
          tr("添加 VicBot 服务", "Add VicBot service"),
          () => {
            panel?.close();
            add();
          },
          "plus",
        ),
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
          if (sameSession(row, directory.get(row.id))) summaries.set(row.id, s);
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
