import { historyAccess } from '../answer/access';
import { db } from "../store";
import { exactPaper, messageDoi } from '../answer/doi';
import { allows, grantForContext, type Capability, type Grant } from "../context/scope";
import type { SemanticUnderstanding } from "../semantics/types";
import type { Actor } from "../engine/tasks";
import type { Task } from "../types";

/**
 * Read-only capabilities a semantic decision may choose.
 *
 * The registry is data, not a keyword table: the model receives the ids and descriptions and may
 * name only one of them. A handler reads the current store or plugin state at call time; none of
 * these capabilities writes, sends a message or changes a permission. Write capabilities must
 * return an explicit confirmation requirement instead of performing the action here.
 */
export interface IntentCapabilityInput {
  text: string;
  language: "zh" | "en";
  understanding: SemanticUnderstanding;
  actor: Actor;
  /** The task or conversation this message belongs to; a fresh message owns a small intake task. */
  task: Task;
}

export interface IntentCapability {
  id: string;
  title: string;
  description: string;
  permissions: readonly string[];
  freshness: "live" | "recent" | "none";
  sideEffects: boolean;
  run(input: IntentCapabilityInput): Promise<string>;
}

const registry = new Map<string, IntentCapability>();

/**
 * The capability each declared permission needs from the task's grant.
 *
 * The names are the same ones the settings and plugin surfaces use, so a capability cannot invent a
 * permission the rest of the host does not know. An unknown permission denies the capability: the
 * model may not widen the list it was offered.
 */
const PERMISSION_CAPABILITY: Record<string, Capability> = {
  "tasks:read": "read",
  "telegram:read": "read",
  "wechat:read": "read",
  "x:read": "read",
  "xiaohongshu:read": "read",
  "feishu:read": "read",
  "mail:read": "read",
  "models:read": "read",
  "workspace:read": "read",
  "library:read": "retrieve",
};

/** Whether the task's grant holds every permission this capability declares. */
export function intentCapabilityAllowed(capability: IntentCapability, grant: Grant): boolean {
  return capability.permissions.every((permission) => {
    const need = PERMISSION_CAPABILITY[permission];
    return !!need && allows(grant, { capability: need });
  });
}

/** The grant a semantic decision runs under: the message's conversation, or the host scope. */
export function intentGrant(taskId: string | null, actorScope: "full" | "standard" | "notify"): Grant {
  return grantForContext(taskId, actorScope);
}

export function registerIntentCapability(capability: IntentCapability): void {
  registry.set(capability.id, capability);
}

export function intentCapability(id: string): IntentCapability | null {
  return registry.get(id) ?? null;
}

export function intentCapabilities(): IntentCapability[] {
  return [...registry.values()];
}

/** The candidate shape the semantic service offers to the model. */
export function intentCapabilityCandidates(grant?: Grant): { id: string; kind: "capability"; title: string; text: string }[] {
  const capabilities = intentCapabilities().filter((capability) => !grant || intentCapabilityAllowed(capability, grant));
  return capabilities.map((capability) => ({
    id: capability.id,
    kind: "capability",
    title: capability.title,
    text: capability.description,
  }));
}

registerIntentCapability({
  id: 'paper.identify', title: 'DOI metadata and save preview', permissions: ['library:read'], freshness: 'recent', sideEffects: false,
  description: 'Identify a single DOI supplied in this message or offer to save it using the interactive catalog. Do not use for personal history, corrections, analysis or multiple papers.',
  async run({ actor, text, language }) {
    const zh = language === 'zh';
    const { externalChannelActor } = await import('../semantics/intake');
    if (actor.scope !== 'full' || externalChannelActor(actor)) return zh ? '请在完全权限设备的文献库中核对 DOI。' : 'Use Library on a full-access device to verify the DOI.';
    const doi = messageDoi(text);
    if (!doi) return zh ? '请单独发送一个完整 DOI，或在文献库中查找论文。' : 'Send one complete DOI or use Find paper in Library.';
    const { cachedDoiLookup } = await import('../lookup');
    const result = cachedDoiLookup(doi);
    const paper = result && exactPaper(result, doi);
    const identity = paper ? [paper.title, paper.authors.slice(0, 3).join(', '), paper.venue, paper.year, paper.provider].filter(Boolean).join(' · ')
      : (zh ? '这条 DOI 的题录尚未核实。' : 'The DOI metadata has not been verified yet.');
    return `${identity}\nhttps://doi.org/${doi}\n` + (zh
      ? '请点消息下方的“联网核对 DOI”查看题录，确认后可保存到文献库。本次没有读取全文或更改阅读状态。'
      : 'Select “Look up DOI online” under your message to review the record and optionally save it. I haven’t read the full text or changed your reading status.');
  },
});

function projectTasks(input: IntentCapabilityInput) {
  const { allowed }=historyAccess(input.task,input.actor,input.task.meta.parallel);
  return db().tasks(100).filter(t=>allowed(t) && t.meta.kind!=='semantic-intake' && t.meta.kind!=='semantic-preview' &&
    t.meta.actorScope!=='notify' && (t.meta.parallel??'')===(input.task.meta.parallel??''));
}

async function systemStatus(input:IntentCapabilityInput): Promise<string> {
  if(input.task.meta.projectBound==='1')return taskList(input,true);
  const { statusSummary } = await import("../engine/host");
  return statusSummary();
}

async function taskStatus(input: IntentCapabilityInput): Promise<string> {
  const { taskStatus: renderTaskStatus } = await import("../engine/host");
  const target = input.understanding.references
    .map(ref => ref.targetId ? db().task(ref.targetId) : null)
    .find((task): task is Task => !!task);
  const task = target ?? input.task;
  if(input.task.meta.projectBound==='1' && !projectTasks(input).some(t=>t.id===task.id))
    return input.language==='zh'?'请指定本项目中要查询的任务。':'Which task in this project should I check?';
  return renderTaskStatus(task);
}

async function taskList(input:IntentCapabilityInput,activeOnly=false): Promise<string> {
  const language=input.language;
  const tasks = input.task.meta.projectBound==='1'
    ? projectTasks(input).filter(t=>!activeOnly || !['done','failed','cancelled'].includes(t.status))
    : db().tasks(20).filter(task => !task.parentId && task.status !== "cancelled" && (task.meta.kind !== "semantic-intake" && task.meta.kind !== "semantic-preview"));
  if(activeOnly && !tasks.length)return language==='zh'?'本项目没有运行中的任务。':'No tasks are running in this project.';
  if (!tasks.length) return language === "zh" ? "当前没有任务。" : "There are no tasks.";
  return tasks.slice(0, 10).map(task => `#${task.id} ${task.title} — ${task.status}`).join("\n");
}

async function telegramStatus(language: "zh" | "en"): Promise<string> {
  const [{ telegramStatusReply, telegramView }] = await Promise.all([import("../telegram-plugin")]);
  return telegramStatusReply(language === "zh", telegramView());
}

async function wechatStatus(language: "zh" | "en"): Promise<string> {
  const { wechatPluginView } = await import("../wechat-plugin");
  const view = wechatPluginView();
  if (!view.installed) return language === "zh" ? "微信插件未安装。" : "The WeChat plugin is not installed.";
  return language === "zh"
    ? `微信插件已安装；公众号${view.officialAccount ? "已配置" : "未配置"}，微信客服${view.customerService ? "已配置" : "未配置"}。配置不代表最近收到过消息。`
    : `The WeChat plugin is installed. Official account: ${view.officialAccount ? "configured" : "not configured"}; customer service: ${view.customerService ? "configured" : "not configured"}. Configuration does not prove a recent message.`;
}

async function xStatus(language: "zh" | "en"): Promise<string> {
  const { xView } = await import("../x");
  const view = xView();
  return language === "zh"
    ? `X 插件${view.installed ? "已安装" : "未安装"}；${view.connected ? `已连接${view.user ? ` @${view.user.username}` : ""}` : "未连接"}${view.problem ? `。${view.problem}` : "。"}`
    : `The X plugin is ${view.installed ? "installed" : "not installed"}; ${view.connected ? `connected${view.user ? ` as @${view.user.username}` : ""}` : "not connected"}${view.problem ? `. ${view.problem}` : "."}`;
}

async function xhsStatus(language: "zh" | "en"): Promise<string> {
  const { xhsPluginView } = await import("../social/xhs-plugin");
  const view = xhsPluginView();
  return language === "zh"
    ? `小红书插件${view.installed ? "已安装" : "未安装"}；自动读取${view.autoRead ? "已开启" : "未开启"}；浏览器${view.browserAvailable ? "可用" : "不可用"}。`
    : `The Xiaohongshu plugin is ${view.installed ? "installed" : "not installed"}; automatic reading is ${view.autoRead ? "on" : "off"}; the browser is ${view.browserAvailable ? "available" : "unavailable"}.`;
}

async function feishuStatus(language: "zh" | "en"): Promise<string> {
  const { feishuView } = await import("../feishu");
  const view = feishuView();
  return language === "zh"
    ? `飞书${view.installed ? "已安装" : "未安装"}；${view.configured ? "已配置" : "未配置"}${view.users.length ? `，已绑定 ${view.users.length} 人` : ""}${view.problem ? `。${view.problem}` : "。"}`
    : `Feishu is ${view.installed ? "installed" : "not installed"}; ${view.configured ? "configured" : "not configured"}${view.users.length ? `, ${view.users.length} bound user(s)` : ""}${view.problem ? `. ${view.problem}` : "."}`;
}

async function mailStatus(language: "zh" | "en"): Promise<string> {
  const { mailboxView } = await import("../mailbox");
  const view = mailboxView();
  const accounts = view.accounts.length;
  return language === "zh"
    ? `邮件${view.installed ? "已安装" : "未安装"}；${accounts ? `已配置 ${accounts} 个账号` : "未配置账号"}${view.outlookReady ? "；Outlook 可用" : ""}。`
    : `Mail is ${view.installed ? "installed" : "not installed"}; ${accounts ? `${accounts} account(s) configured` : "no account configured"}${view.outlookReady ? "; Outlook is available" : ""}.`;
}

async function modelStatus(language: "zh" | "en"): Promise<string> {
  const { modelSettingsView } = await import("../bots/models");
  const view = modelSettingsView();
  const lines = view.bots.slice(0, 8).map(bot => `${bot.name}: ${bot.effective.model}`);
  return lines.join("\n");
}

async function workspaceFiles(input: IntentCapabilityInput): Promise<string> {
  const { taskWorkspaceFiles } = await import("../engine/workspace-index");
  const files = taskWorkspaceFiles(input.task);
  if (!files.length) return input.language === "zh" ? "当前工作区没有已索引的文件。" : "The current workspace has no indexed files.";
  return `${input.language === "zh" ? "工作区文件" : "Workspace files"}:\n${files.slice(0, 40).join("\n")}`;
}

// The shared personal answer planner resolves these operations before a raw capability
// can return text. Unresolved requests must never broaden into an inventory.
async function clarifyLibrary(input: IntentCapabilityInput): Promise<string> {
  return input.language === "zh"
    ? "请说明想查的主题或需要的收藏操作。"
    : "Please name the topic or saved-source operation you want.";
}

registerIntentCapability({
  id: "system.status",
  title: "System status",
  description: "Active tasks, progress, waiting cards and what is running now.",
  permissions: ["tasks:read"], freshness: "live", sideEffects: false,
  run: systemStatus,
});

registerIntentCapability({
  id: "task.status",
  title: "Task or conversation status",
  description: "Status of one named conversation or task, including its current stage and last step. Prefer a reference id when one is offered.",
  permissions: ["tasks:read"], freshness: "live", sideEffects: false,
  run: taskStatus,
});

registerIntentCapability({
  id: "task.list",
  title: "List tasks",
  description: "List recent conversations and their statuses.",
  permissions: ["tasks:read"], freshness: "recent", sideEffects: false,
  run: input => taskList(input),
});

registerIntentCapability({
  id: "telegram.status",
  title: "Telegram connection status",
  description: "Whether the Telegram bot bridge is configured, polling successfully and has a linked private chat.",
  permissions: ["telegram:read"], freshness: "live", sideEffects: false,
  run: input => telegramStatus(input.language),
});

registerIntentCapability({
  id: "wechat.status",
  title: "WeChat connection status",
  description: "Whether the WeChat official-account and WeCom customer-service bridges are installed and configured.",
  permissions: ["wechat:read"], freshness: "recent", sideEffects: false,
  run: input => wechatStatus(input.language),
});

registerIntentCapability({
  id: "x.status",
  title: "X account status",
  description: "Whether the X plugin is installed, configured and connected to an account.",
  permissions: ["x:read"], freshness: "recent", sideEffects: false,
  run: input => xStatus(input.language),
});

registerIntentCapability({
  id: "xiaohongshu.status",
  title: "Xiaohongshu plugin status",
  description: "Whether the Xiaohongshu plugin is installed, automatic reading is enabled and its browser is available.",
  permissions: ["xiaohongshu:read"], freshness: "recent", sideEffects: false,
  run: input => xhsStatus(input.language),
});

registerIntentCapability({
  id: "feishu.status",
  title: "Feishu connection status",
  description: "Whether the Feishu plugin is installed, configured and bound to a user.",
  permissions: ["feishu:read"], freshness: "recent", sideEffects: false,
  run: input => feishuStatus(input.language),
});

registerIntentCapability({
  id: "mail.status",
  title: "Mail account status",
  description: "Whether the mail plugin is installed and which accounts are configured.",
  permissions: ["mail:read"], freshness: "recent", sideEffects: false,
  run: input => mailStatus(input.language),
});

registerIntentCapability({
  id: "model.status",
  title: "Model and bot status",
  description: "Which model each resident bot currently uses.",
  permissions: ["models:read"], freshness: "recent", sideEffects: false,
  run: input => modelStatus(input.language),
});

registerIntentCapability({
  id: "workspace.files",
  title: "Workspace files",
  description: "List files indexed in the current task's workspace. Read-only; never edit or execute them.",
  permissions: ["workspace:read"], freshness: "recent", sideEffects: false,
  run: workspaceFiles,
});

for (const [id, title, description] of [
  ["knowledge.library.list", "Recent saves", "An unfiltered list of saved sources."],
  ["knowledge.library.count", "Library count", "The number of saved sources, optionally for one topic."],
  ["knowledge.library.search", "Search saved sources", "Saved sources filtered by topic or kind."],
  ["knowledge.history", "Personal reading history", "Personal evidence of reading, saving or discussing a work."],
  ["knowledge.synthesize", "Compare saved research", "Compare or synthesize multiple saved works, or suggest what to reread."],
  ["knowledge.source", "Reopen a source", "A source from the last answer, addressed by its displayed position."],
  ["knowledge.library", "Saved library", "Legacy saved-library lookup. Prefer the specific library operation."],
] as const) {
  registerIntentCapability({ id, title, description, permissions: ["library:read"], freshness: "recent", sideEffects: false, run: clarifyLibrary });
}
