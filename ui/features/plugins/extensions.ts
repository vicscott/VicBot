import { api } from "../../core/connection";
import { h, tr } from "../../core/dom";
import { action, confirmed, dialog, group, line, lines, loaded, type Loaded } from "../../core/kit";
import type { localExtensions } from "../../../src/extensions";
type Catalog = ReturnType<typeof localExtensions> & { local: boolean };
const path = "/v1/extensions";
export function mountExtensions(host: HTMLElement, controls: HTMLElement) {
  const send = async (body: Record<string, unknown>) => {
    await api(path, { body });
    await view.reload();
  };
  const view: Loaded = loaded<Catalog>(
    host,
    () => api(path),
    (c) => {
      const pkg = h("input", "field");
      pkg.placeholder = "pi-web-access@0.47.0";
      pkg.setAttribute("aria-label", tr("npm 包和版本", "npm name and version"));
      const inspect = async (item: Catalog["items"][number]) => {
        const { id, sha256 } = item;
        const { tools } = await api<{ tools: { name: string; description: string; schema: unknown }[] }>(path, {
          body: { op: "inspect", id, sha256 },
        });
        const box = dialog(
          item.package,
          h(
            "p",
            "hint",
            tr(
              "仅批准你信任的只读工具。插件在主机执行，可访问本机资源。",
              "Approve only trusted read-only tools. Plugins run on the host and can access local resources.",
            ),
          ),
          tools.length
            ? lines(
                ...tools.map((tool) => {
                  const web = h("input");
                  web.type = "checkbox";
                  web.checked = true;
                  return line(
                    tool.name,
                    `${tool.description ?? ""} ${JSON.stringify(tool.schema)}`,
                    h(
                      "div",
                      "",
                      h("label", "", web, tr("仅联网任务", "Web tasks only")),
                      confirmed("small", tr("授权", "Approve"), tr("确认只读", "Confirm read-only"), async () => {
                        await send({ op: "approve", id, sha256, tool: tool.name, web: web.checked });
                        box.close();
                      }),
                    ),
                  );
                }),
              )
            : h("p", "", tr("未发现可独立执行的只读工具。", "No standalone read-only tools found.")),
        );
      };
      const add = () => {
        const box = dialog(
          tr("安装 Pi 软件包", "Install Pi package"),
          h(
            "p",
            "hint",
            tr(
              "请输入 npm 包名和精确版本。安装会修改个人 Pi 环境，可能运行安装脚本。请先核对作者和版本。",
              "Enter the npm name and exact version. Installation changes your Pi environment and may run scripts. Verify the author and version.",
            ),
          ),
          pkg,
          confirmed("small", tr("安装", "Install"), tr("信任并安装", "Trust and install"), async () => {
            await send({ op: "install", id: pkg.value.trim() });
            box.close();
          }),
        );
      };
      controls.replaceChildren(action("small", tr("刷新本机目录", "Refresh local"), () => view.reload(), "retry"));
      if (c.local) controls.append(action("small", tr("安装软件包", "Install package"), add, "plus"));
      const pro = {
        latex: ["LaTeX", tr("检查论文工程、编辑和编译。", "Check, edit and compile manuscripts.")],
        documents: [tr("文档工具", "Documents"), tr("比较版本，核对 BibTeX 引用。", "Compare revisions and check BibTeX citations.")],
        conference: [
          tr("会议规划", "Conference planner"),
          tr("识别日程冲突，安排转场和导出日历。", "Plan transfers, check overlaps and export a calendar."),
        ],
      } as const;
      const state = (title: string, on: boolean, off = tr("未启用", "Disabled")) =>
        h("span", "plug-name", title, h("span", on ? "status ok" : "status", on ? tr("已启用", "Enabled") : off));
      const tools = c.professional.map(({ id, enabled }) =>
        line(
          state(pro[id][0], enabled),
          `VicBot · ${pro[id][1]}`,
          c.local &&
            action("small", enabled ? tr("停用", "Disable") : tr("启用", "Enable"), () =>
              send({ op: "professional", id, enabled: !enabled }),
            ),
        ),
      );
      if (c.webSearch)
        tools.push(
          line(state("Pi Web Access", true), tr("Pi · 仅联网任务可搜索公开网页。", "Pi · Search public pages in web-enabled tasks.")),
        );
      const guides: HTMLElement[] = [];
      const remaining = new Set(c.approved);
      const revoke = (a: Catalog["approved"][number]) =>
        a.manual
          ? h("span", "hint", "pi-tools.json")
          : c.local && action("small", tr("撤销", "Revoke"), () => send({ op: "revoke", id: a.id }));
      const grant = (a: Catalog["approved"][number]) =>
        line(
          state(a.tool, a.active, tr("授权失效", "Inactive")),
          `${a.package} · ${a.bin}${a.web ? tr(" · 仅联网任务", " · Web tasks only") : ""}`,
          revoke(a),
        );
      for (const item of c.items) {
        const approvals = c.approved.filter((a) => a.package === item.package && a.bin === item.bin);
        approvals.forEach((a) => remaining.delete(a));
        const source = ["Pi", item.package, item.version].filter(Boolean).join(" · ");
        if (item.kind === "skill") {
          const a = approvals[0];
          guides.push(
            line(
              state(item.bin.slice(6), !!a?.active, a ? tr("授权失效", "Inactive") : undefined),
              `${source} · ${item.description}`,
              a && revoke(a),
              c.local &&
                !a?.active &&
                confirmed("small", tr("启用", "Enable"), tr("确认启用", "Confirm"), () =>
                  send({ op: "approve", id: item.id, sha256: item.sha256, web: false, tool: item.bin.slice(6) }),
                ),
            ),
          );
        } else {
          const row = line(
            state(
              item.package,
              approvals.some((a) => a.active),
              tr("未授权", "Not approved"),
            ),
            `Pi · ${item.kind === "mcp" ? "MCP" : "Extension"} · ${item.bin} ${item.version} · ${item.description}`,
            c.local &&
              confirmed("small", tr("查看工具", "Inspect tools"), tr("信任并加载代码", "Trust and load code"), () => inspect(item)),
          );
          if (approvals.length) row.append(h("div", "plug-more", lines(...approvals.map(grant))));
          tools.push(row);
        }
      }
      for (const a of remaining) (a.bin.startsWith("skill:") ? guides : tools).push(grant(a));
      const section = (type: string, title: string, hint: string, rows: HTMLElement[]) => {
        const node = group(title, hint, lines(...rows));
        node.dataset.extension = type;
        return node;
      };
      return [
        section(
          "tools",
          tr("工具插件", "Tools"),
          tr(
            "查看第三方工具会在本机运行插件代码。请只加载可信的软件包。",
            "Inspecting third-party tools runs code locally. Load only trusted packages.",
          ),
          tools,
        ),
        section(
          "skills",
          tr("独立技能", "Individual skills"),
          tr(
            "向模型提供工作指南。启用技能不会授权运行脚本。",
            "Guides for the model. Enabling a skill does not grant script execution.",
          ),
          guides,
        ),
      ];
    },
  );
  return view;
}
