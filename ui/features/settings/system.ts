import { folds } from "./folds";
import "./system.css";
import type { TelemetryReport, telemetryStatus } from "../../../src/telemetry";
import type { SystemLogEntry, SystemLogView, SystemView } from "../../../src/types";
import { api, ApiError } from "../../core/connection";
import { fileSize, h, tr } from "../../core/dom";
import type { Section } from "../../core/feature";
import { action, line, lines, loaded, toggle, type Loaded } from "../../core/kit";
import { data } from "../../core/store";
import { retryText, stateMark, stateOf } from "./engines";

type Telemetry = ReturnType<typeof telemetryStatus> & { preview: TelemetryReport };

const facts = (...rows: [name: string, value: string][]) => h("dl", "facts", ...rows.flatMap(([name, value]) => [h("dt", "", name), h("dd", "", value)]));
/** A size the host could not read is unknown, which is not the same as nothing. */
const size = (bytes: number | null): string => (bytes === null ? tr("未知", "unknown") : bytes ? fileSize(bytes) : "0 KB");
const moment = (at: number | string) => new Date(at).toLocaleString(tr("zh-CN", "en"), { dateStyle: "medium", timeStyle: "medium", hourCycle: "h23" });

function uptime(seconds: number): string {
  const minutes = Math.floor(seconds / 60);
  return minutes < 60 ? tr(`${minutes} 分钟`, `${minutes} min`) : tr(`${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分钟`, `${Math.floor(minutes / 60)} h ${minutes % 60} min`);
}

const overview = (fold: ReturnType<typeof folds>) => ({ counts: n, storage, memory, harness, ...host }: SystemView) => [
  fold(
    tr("运行状况", "Health"),
    "",
    facts(
      ...(data.meta?.you.scope === "notify" ? [[tr("版本", "Version"), host.version] as [string, string]] : []),
      [tr("环境", "Environment"), host.mode === "production" ? tr("正式版", "Production") : tr("开发版", "Development")],
      [tr("已经运行", "Running for"), uptime(host.uptimeSec)],
      [tr("系统", "System"), `${host.platform} ${host.arch}`],
      [tr("进程", "Process"), tr(`${host.pid}，Bun ${host.bun}`, `${host.pid}, Bun ${host.bun}`)],
      [tr("内存", "Memory"), tr(`${size(memory.rss)}，其中 JS 对象 ${size(memory.heapUsed)}`, `${size(memory.rss)}, of which JS objects ${size(memory.heapUsed)}`)],
    ),
  ),
  fold(
    tr("运行内核", "Runtime"),
    "",
    harness.length
      ? lines(...harness.map((engine) => line(engine.name || engine.id, [retryText(engine.retryAt), engine.problem].filter(Boolean).join(" · "), stateMark(stateOf(engine.available, engine.state)))))
      : h("p", "hint", tr("Pi 执行引擎暂不可用。", "Pi runtime is currently unavailable.")),
  ),
  fold(
    tr("存储", "Storage"),
    "",
    facts(
      [tr("数据库", "Database"), tr(`${size(storage.databaseBytes)}，另有预写日志 ${size(storage.walBytes)}`, `${size(storage.databaseBytes)}, plus a write-ahead log of ${size(storage.walBytes)}`)],
      [tr("事件日志", "Event log"), tr(`${size(storage.logBytes)}，${storage.logFiles} 个文件`, `${size(storage.logBytes)}, files: ${storage.logFiles}`)],
      [tr("附件", "Attachments"), tr(`${n.attachments} 个，${size(n.attachmentBytes)}`, `${n.attachments}, ${size(n.attachmentBytes)}`)],
    ),
  ),
  fold(
    tr("记录", "Records"),
    "",
    facts(
      [tr("任务", "Tasks"), tr(`${n.tasks} 个，${n.openTasks} 个还没结束`, `${n.tasks}, ${n.openTasks} still open`)],
      [tr("对话", "Conversations"), tr(`${n.conversations} 个，${n.messages} 条消息`, `${n.conversations}, ${n.messages} messages`)],
      [tr("运行", "Runs"), tr(`${n.runs} 次，${n.runningRuns} 次正在进行`, `${n.runs}, ${n.runningRuns} in progress`)],
      [tr("待处理", "Waiting"), tr(`${n.openCards} 张卡片`, `${n.openCards} open cards`)],
      [tr("定期关注", "Watches"), tr(`${n.watchesArmed} 个开着，${n.watchesDue} 个到时间了，${n.watchDeliveriesPending} 份结果待发送`, `${n.watchesArmed} on, ${n.watchesDue} due, ${n.watchDeliveriesPending} reports to send`)],
      [tr("知识库", "Library"), tr(`${n.library} 份资料`, `${n.library} sources`)],
    ),
  ),
];

const eventLine = ({ event, ts, level, details }: SystemLogEntry) =>
  line(h("code", "", event), [moment(ts), ...Object.entries(details).map(([key, value]) => `${key}=${value}`)].join(" · "), level !== "info" && h("span", `status ${level === "error" ? "bad" : "warn"}`, level === "error" ? tr("错误", "Error") : tr("警告", "Warning")));

/** The switch alone would be a promise this host may not be able to keep, or to break. */
export function telemetryNote({ blocked, configured, enabled, lastSentAt }: Pick<Telemetry, "blocked" | "configured" | "enabled" | "lastSentAt">): string {
  if (blocked) return tr("主机的环境变量关掉了它，所以什么都不会发送。", "The host's environment turns this off, so nothing is sent.");
  if (!configured) return tr("这台主机没有设置接收地址，所以打开了也不会发送。", "This host has no address to send to, so nothing is sent even when this is on.");
  if (lastSentAt) return tr(`上次发送：${moment(lastSentAt)}。`, `Last sent: ${moment(lastSentAt)}.`);
  return enabled ? tr("还没有发送过。", "Nothing has been sent yet.") : tr("什么都不会发送。", "Nothing is sent.");
}

export const system: Section = {
  id: "system",
  group: "host",
  title: () => tr("系统", "System"),
  mount(host) {
    const fold = folds();
    const boxes: Loaded[] = [];
    // Each part asks for itself, so one that fails never hides the others.
    const part = <T>(cls: string, get: () => Promise<T>, draw: Parameters<typeof loaded<T>>[2]) => {
      const node = h("div", cls);
      host.append(node);
      const box = loaded(node, get, draw);
      boxes.push(box);
      return box;
    };
    const refresh = h("div", "tools", action("small", tr("刷新运行信息", "Refresh diagnostics"), () => Promise.all(boxes.map((box) => box.reload())), "retry"));
    part("section", () => api<SystemView>("/v1/system"), overview(fold));
    if (data.meta?.you.scope === "full") {
      part("", () => api<SystemLogView>("/v1/system/logs?limit=30"), (log) =>
        fold(
          tr("最近事件", "Recent events"),
          [log.truncated && tr("没有列出更早的记录。", "Older records are not listed."), log.malformed > 0 && tr(`跳过了 ${log.malformed} 行读不懂的记录。`, `Lines that could not be read and were skipped: ${log.malformed}.`)].filter(Boolean).join(" "),
          log.entries.length ? lines(...log.entries.map(eventLine)) : h("p", "hint", log.exists ? tr("还没有记录。", "No records yet.") : tr("日志文件还没有生成。", "The log file does not exist yet.")),
        ),
      );
      const statistics: Loaded = part(
        "",
        // A host older than this feature sends nothing, so there is nothing to switch.
        () => api<Telemetry>("/v1/telemetry").catch((err) => {
          if (err instanceof ApiError && err.status === 404) return null;
          throw err;
        }),
        (view) => {
          if (!view) return null;
          const name = tr("发送匿名统计", "Send anonymous statistics");
          return fold(
            tr("匿名统计", "Anonymous statistics"),
            tr("打开后每天发送一次，只有数量：VicBot 版本、系统和处理器类型、配对了几台设备、用过哪些内置引擎和模型、多少运行和任务成功或失败。不含消息、提示词、标题、文件路径、设备名和密钥。接收方保留国家，不保留 IP 地址。", "When on, it is sent once a day and holds only counts: the VicBot version, the system and CPU type, how many devices are paired, which built-in engines and models ran, and how many runs and tasks passed or failed. No messages, prompts, titles, file paths, device names or keys. The receiver keeps the country and drops the IP address."),
            lines(
              line(
                name,
                telemetryNote(view),
                toggle(name, view.enabled === true, async (on) => {
                  await api(`/v1/telemetry/${on ? "enable" : "disable"}`, { method: "POST" });
                  await statistics.reload();
                }),
              ),
            ),
            h("details", "system-preview", h("summary", "", tr("看看会发送什么", "See what would be sent")), h("pre", "", JSON.stringify(view.preview, null, 2))),
          );
        },
      );
    }
    host.append(refresh);
    return { destroy: () => boxes.forEach((box) => box.destroy()) };
  },
};
