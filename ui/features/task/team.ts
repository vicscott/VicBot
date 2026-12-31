import type { Status, Task } from "../../../src/types";
import type { Team } from "../../../src/engine/team";
import { api } from "../../core/connection";
import { errorText, h, icon, tr, type IconName } from "../../core/dom";
import { data, onMessage, partKey, partTitle } from "../../core/store";
import { toneOf } from "../../core/status";

export type { Team };
export type Item = Team["board"]["items"][number] & { key: string };

const BOT: Record<string, string> = { host: "Host", researcher: "Researcher", coder: "Coder", operator: "Operator", reviewer: "Verifier" };
export const ownerMark = (owner: string): HTMLElement => h("span", "owner", icon(owner as IconName), BOT[owner] ?? owner);

/** A replan keeps the earlier round's parts on record. Only the newest round is the plan. */
export function newestRound<T>(items: T[], key: (item: T) => string): T[] {
  const round = (item: T) => Number.parseInt(key(item), 10) || 0;
  const newest = Math.max(0, ...items.map(round));
  return items.filter((item) => round(item) === newest);
}

/** The current plan, as the server tells it. */
export const planItems = (team: Team): Item[] => team.board.items.filter((item): item is Item => !!item.key && (!item.parentId || item.parentId === team.rootId));
export const itemsOf = (team: Team): Item[] => newestRound(planItems(team), (item) => item.key);

/** A part older than the task list on this page still has the title the server sent with the plan. */
export function nameOf(item: Item, team: Team): string {
  const task = data.tasks.get(item.childTaskId);
  return task ? partTitle(task) : (team.board.parts.find((part) => part.id === item.childTaskId)?.title ?? partKey(item.key));
}

export function partsOf(taskId: string): Task[] {
  const kids = [...data.tasks.values()].filter((task) => task.parentId === taskId && task.planKey);
  return newestRound(kids, (task) => task.planKey!).sort((a, b) => partKey(a.planKey!).localeCompare(partKey(b.planKey!)));
}

/** Before the plan exists, its place says what is being decided. */
export const unplanned = (status: Status): string =>
  toneOf(status) === "run" || status === "queued" ? tr("VicBot 正在拆解这个任务", "VicBot is planning the parts") : tr("这个任务没有拆分，由 VicBot 直接完成", "This task has no parts. VicBot handles it directly");

/** One tick per part: the whole plan at a glance, in the width of a word. */
export function ticks(parts: { status: Status; paused?: boolean }[]): HTMLElement {
  const done = parts.filter((part) => part.status === "done").length;
  return h("span", "progress", h("span", "ticks", ...parts.map((part) => h("i", toneOf(part.status, part.paused)))), h("b", "", `${done}/${parts.length}`));
}

export interface TeamFeed {
  readonly team: Team | null;
  readonly error: string;
  refresh(): void;
  stop(): void;
}
interface Shared {
  team: Team | null;
  error: string;
  users: Set<() => void>;
  pull(): Promise<void>;
  stop(): void;
}
const feeds = new Map<string, Shared>();

/** The title block, board and brief all read one Team, fetched once per burst of changes. */
export function followTeam(taskId: string, listener: () => void): TeamFeed {
  let feed = feeds.get(taskId);
  if (!feed) {
    let timer: Timer | undefined;
    const soon = () => {
      timer ??= setTimeout(() => {
        timer = undefined;
        void shared.pull();
      }, 400);
    };
    const mine = (id: string | null) => !!id && (id === taskId || data.tasks.get(id)?.rootId === taskId);
    const off = onMessage((m) => {
      if (!m || (m.type === "task" && m.task.rootId === taskId) || (m.type === "event" && mine(m.taskId)) || (m.type === "card" && mine(m.card.taskId))) soon();
    });
    const shared: Shared = {
      team: null,
      error: "",
      users: new Set(),
      async pull() {
        try {
          shared.team = await api<Team>(`/v1/tasks/${taskId}/team`);
          shared.error = "";
        } catch (err) {
          shared.error = errorText(err);
        }
        for (const user of [...shared.users]) user();
      },
      stop() {
        off();
        clearTimeout(timer);
        feeds.delete(taskId);
      },
    };
    feeds.set(taskId, (feed = shared));
    void feed.pull();
  }
  const own = feed;
  own.users.add(listener);
  return {
    get team() {
      return own.team;
    },
    get error() {
      return own.error;
    },
    refresh: () => void own.pull(),
    stop() {
      own.users.delete(listener);
      if (!own.users.size) own.stop();
    },
  };
}
