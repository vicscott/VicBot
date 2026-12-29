import "./board.css";
import { h, patch, svg, thousands, tr } from "../../core/dom";
import type { Panel } from "../../core/feature";
import { statusMark, toneOf } from "../../core/status";
import { data, partKey, readable } from "../../core/store";
import { marks, verdicts } from "../task/rule";
import { followTeam, itemsOf, nameOf, ownerMark, unplanned, type Item, type Team } from "../task/team";
import { edges, lane, layers, wire, type Box } from "./graph";

const LANE = 14;

function partNode(item: Item, team: Team, open: () => void, current: boolean): HTMLElement {
  const rules = verdicts(item, team.board.checks);
  const coordination = team.board.coordination?.find(row => row.taskId === item.childTaskId);
  const summary = [
    coordination?.chairGeneration && tr(`分支 Chair 第 ${coordination.chairGeneration} 代`, `Chair ${coordination.chairGeneration}`),
    coordination?.assignmentRevision && tr(`分派 v${coordination.assignmentRevision}`, `Brief v${coordination.assignmentRevision}`),
    coordination?.received && tr(`收到 ${coordination.received} 条消息`, `Messages received ${coordination.received}`),
    coordination?.pendingQuestions && tr(`${coordination.pendingQuestions} 个问题待答`, `Awaiting answers ${coordination.pendingQuestions}`),
  ].filter(Boolean).join(' · ');
  const tokens = data.tasks.get(item.childTaskId)?.tokens;
  const tone = toneOf(item.status, item.paused);
  const line = tone === "ok" ? team.board.parts.find((entry) => entry.id === item.childTaskId)?.lead : ["warn", "bad", "ask"].includes(tone) ? item.reason : null;
  const node = h(
    "button",
    "part",
    h("span", "part-head", h("code", "", partKey(item.key)), ownerMark(item.owner), statusMark(item.status, item.paused)),
    h("strong", "", nameOf(item, team)),
    summary && h('span','part-line',summary),
    line && h("span", "part-line", readable(line)),
    item.deliverables.length > 0 && h("span", "part-files", ...item.deliverables.map((file) => h("code", "", file))),
    (rules.length > 0 || !!tokens) && h("span", "part-foot", rules.length > 0 && h("span", "", tr("核验", "Checks"), marks(rules)), !!tokens && h("span", "", `${thousands(tokens)} tokens`)),
  );
  node.onclick = open;
  if (current) node.setAttribute("aria-current", "true");
  return h("li", `slot ${tone}`, node);
}

export const board: Panel = {
  id: "board",
  title: () => tr("看板", "Board"),
  icon: "task",
  worlds: ["task"],
  mount(host, context) {
    const top = h("button", "rail-bar top");
    top.onclick = () => context.openPanel("brief");
    const bottom = h("div", "rail-bar bottom");
    const wires = svg("svg", { class: "wires", "aria-hidden": "true" });
    const stack = h("div", "stack");
    const frame = h("div", "frame", top, stack, bottom);
    frame.prepend(wires);
    const note = h("p", "hint");
    host.append(frame, note);

    let rows: Item[][] = [];
    let first = true;
    const slot = (key: string) => stack.querySelector<HTMLElement>(`[data-key="${CSS.escape(key)}"]`)!;
    /** A layer still rising into place is its own offset parent, so the steps up to the frame are added. */
    const inFrame = (node: HTMLElement): Box => {
      const box = { x: 0, y: 0, w: node.offsetWidth, h: node.offsetHeight };
      for (let at: HTMLElement | null = node; at && at !== frame; at = at.offsetParent as HTMLElement | null) {
        box.x += at.offsetLeft;
        box.y += at.offsetTop;
      }
      return box;
    };

    const drawWires = () => {
      const narrow = host.clientWidth < 560;
      frame.classList.toggle("narrow", narrow);
      const lanes = Math.max(1, ...rows.map((row) => row.length));
      frame.style.setProperty("--gutter", `${(Math.min(lanes, 4) + 1) * LANE + 6}px`);
      const area: Box = { x: 0, y: top.offsetTop + top.offsetHeight, w: frame.clientWidth, h: bottom.offsetTop - top.offsetTop - top.offsetHeight };
      const place = new Map<string, { box: Box; dot: { x: number; y: number }; tone: string }>();
      for (const row of rows)
        for (const [i, item] of row.entries()) {
          const box = inFrame(slot(item.key));
          place.set(item.key, { box, dot: { x: LANE + Math.min(i, 3) * LANE, y: box.y + 22 }, tone: toneOf(item.status, item.paused) });
        }
      wires.setAttribute("viewBox", `0 0 ${frame.clientWidth} ${frame.clientHeight}`);
      const lines = edges(rows).map(({ from, to, skips }) => {
        const a = from === null ? null : place.get(from)!;
        const b = to === null ? null : place.get(to)!;
        const d = narrow
          ? lane(a?.dot ?? null, b?.dot ?? null, skips, { top: area.y, bottom: area.y + area.h, spare: LANE * (Math.min(lanes, 4) + 1) })
          : wire(a?.box ?? null, b?.box ?? null, skips, area);
        // Work flows along a line once what it waits for is finished.
        const ready = !a || a.tone === "ok";
        const state = !ready ? "wait" : !b || b.tone === "ok" ? "past" : b.tone === "run" ? "flow" : "wait";
        // Only a finished line is drawn in, so only it needs its length counted as one.
        return svg("path", { d, class: state, ...(state === "past" ? { pathLength: 1 } : {}) });
      });
      const dots = narrow ? [...place.values()].map(({ dot, tone }) => svg("circle", { cx: dot.x, cy: dot.y, r: 4.5, class: tone })) : [];
      // Finished lines go last, so a dashed one never cuts across them.
      wires.replaceChildren(...lines.sort((p, q) => Number(p.classList.contains("past")) - Number(q.classList.contains("past"))), ...dots);
    };

    const draw = () => {
      const { team } = feed;
      if (!team) {
        note.textContent = feed.error || tr("正在读取看板", "Loading the board");
        frame.hidden = true;
        return;
      }
      const { board: view, workorder } = team;
      frame.hidden = false;
      const items = itemsOf(team);
      rows = layers(items);
      const goal = readable(workorder.goal.split("\n")[0] ?? "");
      patch(top, [{ key: "brief", sig: `${workorder.revision}${goal}`, make: () => h("span", "", h("small", "", tr("说明", "Brief")), h("b", "", `v${workorder.revision}`), h("span", "clip", goal)) }]);
      const state = data.tasks.get(team.rootId)?.status ?? view.status;
      patch(bottom, [{
        key: "out",
        sig: `${state}${view.files.join()}`,
        make: () => h("span", "", h("small", "", tr("交付", "Delivery")), state === "done" ? statusMark(state) : h("span", "", tr("各部分完成并通过核验后交付", "Delivered once every part is done and checked")), ...view.files.map((file) => h("code", "", file))),
      }]);

      const plan = rows.length ? rows : null;
      patch(stack, plan ? plan.map((_, i) => ({ key: `row${i}`, sig: "", make: () => h("ol", "layer") })) : [{ key: "none", sig: state, make: () => h("p", "planning", unplanned(state)) }]);
      for (const [i, row] of rows.entries())
        patch(stack.children[i] as HTMLElement, row.map((item) => {
          const id = item.conversationId ?? "";
          const current = !!id && context.branch() === id;
          const lead = view.parts.find((entry) => entry.id === item.childTaskId)?.lead;
          return {
            key: item.key,
            sig: [JSON.stringify(view.coordination?.find(row=>row.taskId===item.childTaskId)), item.status, item.paused, item.reason, lead, current, nameOf(item, team), data.tasks.get(item.childTaskId)?.tokens, ...verdicts(item, view.checks).map((entry) => entry.ok)].join("|"),
            make: () => {
              const node = partNode(item, team, () => context.openBranch(current ? null : id), current);
              node.dataset.key = item.key;
              return node;
            },
          };
        }));

      note.textContent = view.truncated ? tr("任务太多，这里没有列全。", "There are more parts than this view can list.") : "";
      drawWires();
      if (first && items.length) {
        first = false;
        frame.classList.add("draw-in");
        setTimeout(() => frame.classList.remove("draw-in"), 1400);
      }
    };

    const feed = followTeam(context.conversation.taskId!, draw);
    context.onBranch(draw);
    const resize = new ResizeObserver(() => rows.length && drawWires());
    resize.observe(host);
    draw();
    return {
      destroy() {
        feed.stop();
        resize.disconnect();
      },
    };
  },
};
