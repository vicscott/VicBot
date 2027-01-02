import type { Effort, RelatedConversationView, Route } from "../../../src/types";
import { act } from "../../core/connection";
import { button, h, swap, tr, when } from "../../core/dom";
import { action, choice, dialog, group, line, lines, toggle } from "../../core/kit";
import { data } from "../../core/store";

/** How a new Talk is to be handled. Empty means VicBot decides. */
export interface Options {
  route: Route | "";
  effort: Effort | "";
  web?: boolean;
  connections?: boolean;
  browser: boolean;
  snapshot: boolean;
}

export const usualOptions = (): Options => ({ route: "", effort: "", web:true, browser: false, snapshot: !!data.meta?.capabilities.snapshots?.enabled });

const ROUTE: Record<Route, () => string> = { explore: () => tr("研究", "Research"), build: () => tr("编程", "Build"), operate: () => tr("执行", "Operate") };
const EFFORT: Record<Effort, () => string> = { quick: () => tr("快速", "Quick"), standard: () => tr("标准", "Standard"), deep: () => tr("深度", "Deep") };
export const routeName = (route: Route): string => ROUTE[route]();
export const effortName = (effort: Effort): string => EFFORT[effort]();

/** What differs from the usual, in words. */
export function changesOf(options: Options): { key: keyof Options; label: string }[] {
  const found: { key: keyof Options; label: string }[] = [];
  if(options.connections)found.push({key:'connections',label:tr('使用已连接服务','Connected services')});
  if(options.web===false)found.push({key:'web',label:tr('不联网查找','Web research off')});
  if (options.route) found.push({ key: "route", label: routeName(options.route) });
  if (options.effort) found.push({ key: "effort", label: effortName(options.effort) });
  if (options.browser) found.push({ key: "browser", label: tr("可以用浏览器", "May use a browser") });
  if (options.snapshot !== usualOptions().snapshot) found.push({ key: "snapshot", label: options.snapshot ? tr("先留快照", "Snapshot first") : tr("不留快照", "No snapshot") });
  return found;
}

/** Only what was changed travels with the message, so the host's own defaults keep applying. */
export const payloadOf = (options: Options): Record<string, unknown> => Object.fromEntries(changesOf(options).map(({ key }) => [key, options[key]]));

interface Preview {
  route: Route | null;
  effort: Effort | null;
  web?: boolean;
  idea?: boolean;
  triage?: boolean;
  harness?: string | null;
  packs?: { name: string }[];
  related: RelatedConversationView[];
}

export interface Asked {
  options: Options;
  /** Null in a conversation that already runs its own way; then only the preview is offered. */
  set: ((options: Options) => void) | null;
  /** The message as it stands, for the preview. */
  message(): { text: string };
  /** Goes on in an earlier conversation, taking the unsent words along. */
  leave(taskId: string): void;
}

export function openOptions({ options, set, message, leave }: Asked): void {
  const now = { ...options };
  const pick = (part: Partial<Options>) => set?.({ ...Object.assign(now, part) });
  const can = data.meta?.capabilities;
  const flip = (key: "browser" | "snapshot", label: string, note: string) => {
    const node = toggle(label, now[key], (on) => {
      node.ariaChecked = String(on);
      pick({ [key]: on });
    });
    return line(label, note, node);
  };

  const outcome = h("div", "group");
  outcome.ariaLive = "polite";
  const look = action("", tr("预览", "Preview"), async () => swap(outcome, ...foresight(await act<Preview>({ type: "preview", ...message() }))));
  look.disabled = !message().text;

  function foresight(seen: Preview): HTMLElement[] {
    const engine = seen.harness && (data.meta?.harness?.find((entry) => entry.id === seen.harness)?.name ?? seen.harness);
    const how = [seen.route && routeName(seen.route), seen.effort && effortName(seen.effort), seen.web && tr("会上网查资料", "looks things up online"), engine].filter(Boolean).join(" · ");
    const found: HTMLElement[] = [h("p", "", seen.idea ? tr("会记成一个想法，不会开工。", "Kept as an idea. No work starts.") : seen.triage ? tr("VicBot 会先看一眼，再决定要不要动手。", "VicBot looks first, then decides whether to start.") : how)];
    if (seen.packs?.length) found.push(h("p", "hint", `${tr("会用到：", "Uses: ")}${seen.packs.map((pack) => pack.name).join(tr("、", ", "))}`));
    if (seen.related.length)
      found.push(
        h("p", "hint", tr("以前聊过相近的事，可以带着这段话过去接着说。", "You have talked about something close. Take these words there and go on.")),
        lines(
          ...seen.related.map((item) =>
            line(
              item.title,
              when(item.touched),
              button("small", tr("过去接着说", "Go on there"), () => {
                sheet.close();
                leave(item.id);
              }),
            ),
          ),
        ),
      );
    return found;
  }

  const auto: [string, string] = ["", tr("自动", "Automatic")];
  const sheet = dialog(
    set ? tr("处理方式", "How to handle it") : tr("先看看会怎样", "See it first"),
    set && choice("route", tr("交给谁", "Who takes it"), [auto, ...(Object.keys(ROUTE) as Route[]).map((key): [string, string] => [key, routeName(key)])], now.route, (route) => pick({ route: route as Options["route"] })),
    set && choice("effort", tr("花多少功夫", "How much effort"), [auto, ...(Object.keys(EFFORT) as Effort[]).map((key): [string, string] => [key, effortName(key)])], now.effort, (effort) => pick({ effort: effort as Options["effort"] })),
    set &&
      (can?.browser?.enabled || can?.snapshots) &&
      lines(
        now.web!==false && can.browser?.enabled && flip("browser", tr("可以用浏览器", "May use a browser"), tr("需要登录或点按的网页会在主机上打开。", "Pages that need a sign-in or a click open on the host.")),
        can.snapshots && flip("snapshot", tr("动手前留一份快照", "Take a snapshot first"), tr("记下文件夹原来的样子，改坏了可以对照。", "Keeps what the folder looked like, to compare against.")),
      ),
    group(set ? tr("先看看会怎样", "See it first") : "", tr("不会开工，但可能要请模型读一遍这段话。", "Nothing starts, though a model may have to read the message once."), h("div", "tools", look), outcome),
  );
}
