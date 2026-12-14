/** Lightweight client-side i18n (zh-CN / en) and Consumer vs Developer UI mode state. */

export type Lang = "zh" | "en";

const LANG_KEY = "vicbot.lang";
const DEV_KEY = "vicbot.devMode";

function detectLang(): Lang {
  try {
    const saved = localStorage.getItem(LANG_KEY);
    if (saved === "zh" || saved === "en") return saved;
  } catch {}
  try {
    const nav = (navigator.language || "").toLowerCase();
    if (nav.startsWith("zh")) return "zh";
  } catch {}
  return "en";
}

function loadDevMode(): boolean {
  try {
    return localStorage.getItem(DEV_KEY) === "1";
  } catch {
    return false;
  }
}

let currentLang: Lang = detectLang();
let devMode: boolean = loadDevMode();
const listeners = new Set<() => void>();

export function getLang(): Lang {
  return currentLang;
}

export function setLang(lang: Lang): void {
  if (lang === currentLang) return;
  currentLang = lang;
  try {
    localStorage.setItem(LANG_KEY, lang);
  } catch {}
  applyRootAttrs();
  for (const fn of listeners) fn();
}

export function isDevMode(): boolean {
  return devMode;
}

export function setDevMode(on: boolean): void {
  if (on === devMode) return;
  devMode = on;
  try {
    localStorage.setItem(DEV_KEY, on ? "1" : "0");
  } catch {}
  applyRootAttrs();
  for (const fn of listeners) fn();
}

export function onUiPrefsChange(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function applyRootAttrs(): void {
  if (typeof document === "undefined") return;
  document.documentElement.lang = currentLang === "zh" ? "zh-CN" : "en";
  document.documentElement.dataset.devMode = devMode ? "1" : "0";
}

const DICT: Record<string, { zh: string; en: string }> = {
  home: { zh: "首页", en: "Home" },
  chats: { zh: "会话", en: "Chats" },
  now: { zh: "刚刚", en: "now" },
  startedStatus: { zh: "已开始 #{id}：{plan}。完成后我会汇报。", en: "Started #{id}: {plan}. I'll report when it's done." },
  index: { zh: "索引", en: "Index" },
  interruptRedirect: { zh: "打断并改向", en: "Interrupt and redirect" },
  recentConversations: { zh: "最近会话", en: "Recent conversations" },
  homeKicker: { zh: "工作台", en: "WORKSPACE" },
  homeActive: { zh: "进行中", en: "In progress" },
  homeNeedsYou: { zh: "等待你处理", en: "Needs you" },
  homeNoActive: { zh: "当前没有进行中的任务。", en: "Nothing running right now." },
  homeNoAttention: { zh: "没有等待你处理的事项。", en: "Nothing needs your attention." },
  homeViewAll: { zh: "查看全部", en: "View all" },
  homeContinue: { zh: "继续对话", en: "Continue" },
  homeUpdated: { zh: "更新于 {time}", en: "Updated {time}" },
  homeActivity: { zh: "正在处理", en: "Working" },
  homeWaiting: { zh: "等待处理", en: "Waiting" },
  homeLatestReply: { zh: "最新进展", en: "Latest activity" },
  newConv: { zh: "新对话", en: "New conversation" },
  newConvPlus: { zh: "＋ 新对话", en: "＋ New conversation" },
  filterAll: { zh: "全部", en: "All" },
  filterActive: { zh: "进行中", en: "Active" },
  filterDone: { zh: "已完成", en: "Done" },
  tools: { zh: "工具", en: "Tools" },
  watches: { zh: "定时关注", en: "Watches" },
  alarms: { zh: "闹钟", en: "Alarms" },
  alarmIntro: { zh: "设定一次性或重复任务。每次触发都会在主机本地时间创建新对话。", en: "Schedule a one-time or recurring task. Each firing starts a fresh conversation on the host's local clock." },
  alarmEmpty: { zh: "还没有闹钟。创建第一个定时任务吧。", en: "No alarms yet. Create your first scheduled task." },
  alarmPluginRequired: { zh: "请先在插件市场安装「闹钟与提醒」。", en: "Install “Alarms & reminders” from the plugin market first." },
  alarmNext: { zh: "下次：{time}", en: "Next: {time}" },
  alarmResume: { zh: "恢复", en: "Resume" },
  alarmPause: { zh: "暂停", en: "Pause" },
  alarmOpenLast: { zh: "上次任务", en: "Last task" },
  alarmDelete: { zh: "删除", en: "Delete" },
  alarmDeleteConfirm: { zh: "删除闹钟「{title}」？已经创建的任务不会受影响。", en: "Delete alarm “{title}”? Tasks it already created are not affected." },
  alarmTimeZone: { zh: "时间使用主机时区：{zone}", en: "Times use the host timezone: {zone}" },
  alarmRequired: { zh: "请填写标题和要执行的事情。", en: "Write a title and what VicBot should do." },
  alarmCreated: { zh: "闹钟已创建。", en: "Alarm created." },
  alarmTitleLabel: { zh: "标题", en: "Title" },
  alarmGoalLabel: { zh: "让 VicBot 做什么？", en: "What should VicBot do?" },
  alarmTitlePlaceholder: { zh: "每周文献回顾", en: "Weekly literature review" },
  alarmGoalPlaceholder: { zh: "总结过去一周单细胞基因组学的新论文，并给出出处。", en: "Summarize the past week's papers in single-cell genomics, with sources." },
  alarmCadenceLabel: { zh: "重复", en: "Repeat" },
  alarmWeekdayLabel: { zh: "星期", en: "Day" },
  alarmTimeLabel: { zh: "时间", en: "Time" },
  alarmDateLabel: { zh: "日期和时间", en: "Date and time" },
  alarmRouteLabel: { zh: "任务类型", en: "Task type" },
  alarmEffortLabel: { zh: "投入程度", en: "Effort" },
  alarmCreate: { zh: "创建闹钟", en: "Create alarm" },
  alarmOnce: { zh: "仅一次", en: "Once" },
  alarmDaily: { zh: "每天", en: "Daily" },
  alarmWeekly: { zh: "每周", en: "Weekly" },
  alarmPluginInstalled: { zh: "已安装", en: "Installed" },
  alarmPluginRemoved: { zh: "未安装", en: "Not installed" },
  alarmPluginOpen: { zh: "打开闹钟", en: "Open alarms" },
  alarmPluginInstall: { zh: "安装闹钟插件", en: "Install Alarms" },
  alarmPluginUninstall: { zh: "卸载闹钟插件", en: "Uninstall Alarms" },
  alarmPluginConfirm: { zh: "卸载会暂停所有闹钟，但保留设置。重新安装后可恢复。", en: "Uninstalling pauses every alarm but keeps its settings. You can resume them after reinstalling." },
  alarmPluginInstalledMsg: { zh: "闹钟插件已安装。", en: "Alarms plugin installed." },
  alarmPluginRemovedMsg: { zh: "闹钟插件已卸载，所有闹钟已暂停。", en: "Alarms uninstalled; every alarm is paused." },
  alarmStatCount: { zh: "闹钟数量", en: "Alarms" },
  alarmStatArmed: { zh: "正在运行", en: "Armed" },
  alarmPluginTitle: { zh: "闹钟与提醒", en: "Alarms & reminders" },
  libPluginInstalled: { zh: "已安装", en: "Installed" },
  libPluginRemoved: { zh: "未安装", en: "Not installed" },
  libPluginOpen: { zh: "打开知识库导入", en: "Open library import" },
  libPluginInstall: { zh: "安装文献导入插件", en: "Install Library import" },
  libPluginUninstall: { zh: "卸载文献导入插件", en: "Uninstall Library import" },
  libPluginInstalledMsg: { zh: "文献导入插件已安装。打开文献库即可选择导出文件。", en: "Library import installed. Open the library to choose an export file." },
  libPluginRemovedMsg: { zh: "文献导入插件已卸载，已保存的文献不受影响。", en: "Library import uninstalled; saved sources are unaffected." },
  libPluginTitle: { zh: "文献导入", en: "Library import" },
  libPluginDesc: { zh: "从 Zotero 或 EndNote 批量导入已读文献，自动按 DOI 去重。支持 zotero.sqlite、Zotero JSON、EndNote XML 与 RIS。", en: "Bulk-import an existing reference library from Zotero or EndNote, deduplicated by DOI. Accepts zotero.sqlite, Zotero JSON, EndNote XML and RIS." },
  libPluginFormats: { zh: "zotero.sqlite · Zotero JSON · EndNote XML · RIS", en: "zotero.sqlite · Zotero JSON · EndNote XML · RIS" },
  libBulkLabel: { zh: "从 Zotero / EndNote 导入", en: "Import from Zotero or EndNote" },
  libBulkDesc: { zh: "选择导出文件：zotero.sqlite、Zotero JSON、EndNote XML 或 RIS。只有带 DOI 或 URL 的条目会保存；重复条目会合并而不是复制。", en: "Choose an export: zotero.sqlite, Zotero JSON, EndNote XML or RIS. Only entries with a DOI or URL are saved, and duplicates merge instead of copying." },
  libBulkNote: { zh: "文件只在本机解析，不会上传到外部服务。", en: "The file is parsed on this host only and is not sent to any external service." },
  libBulkPick: { zh: "先选择一个导出文件。", en: "Choose an export file first." },
  libBulkWorking: { zh: "正在导入…", en: "Importing…" },
  libBulkDone: { zh: "新增 {imported} 条，合并 {merged} 条，跳过 {skipped} 条。", en: "Imported {imported} new, merged {merged}, skipped {skipped}." },
  mailPluginInstalled: { zh: "已安装", en: "Installed" },
  mailPluginRemoved: { zh: "未安装", en: "Not installed" },
  mailPluginOpen: { zh: "打开邮箱", en: "Open mailbox" },
  mailPluginInstall: { zh: "安装邮箱插件", en: "Install Mailbox" },
  mailPluginUninstall: { zh: "卸载邮箱插件", en: "Uninstall Mailbox" },
  mailPluginConfirm: { zh: "卸载后 VicBot 无法读写信，已保存的账号会保留。重新安装后可继续使用。", en: "Uninstalling stops all mail access. Saved accounts stay on this host and work again after reinstalling." },
  mailPluginInstalledMsg: { zh: "邮箱插件已安装。", en: "Mailbox plugin installed." },
  mailPluginRemovedMsg: { zh: "邮箱插件已卸载，账号已保留。", en: "Mailbox uninstalled; accounts are kept." },
  mailStatAccounts: { zh: "账号", en: "Accounts" },
  mailStatProviders: { zh: "服务商", en: "Providers" },
  mailStatNone: { zh: "无", en: "none" },
  mailPluginTitle: { zh: "邮箱", en: "Mailbox" },
  mailPluginDesc: { zh: "接入 QQ 邮箱、Gmail、163/126、Outlook 或自定义 IMAP，让 VicBot 读信、摘要和起草回复。邮件正文按不可信数据处理。", en: "Connect QQ Mail, Gmail, 163/126, Outlook or a custom IMAP account so VicBot can read, summarize and draft replies. Message text is always treated as untrusted data." },
  alarmPluginDesc: { zh: "按主机本地时间创建一次性、每天或每周任务。例如每周一上午 10 点总结过去一周的文献。", en: "Create one-time, daily or weekly tasks on the host's local clock — for example, summarize the week's literature every Monday at 10:00." },

  library: { zh: "知识库", en: "Library" },
  libraryEditTitle: { zh: "编辑已存资料", en: "Edit saved source" },
  libraryTitlePlaceholder: { zh: "标题", en: "Title" },
  libraryNotePlaceholder: { zh: "为什么保存它", en: "Why you saved it" },
  libraryTagsPlaceholder: { zh: "标签，用逗号分隔", en: "tags, comma separated" },
  libraryAuthorsPlaceholder: { zh: "作者，用 ; 分隔", en: "Authors, separated by ;" },
  libraryYearPlaceholder: { zh: "年份", en: "Year" },
  libraryVenuePlaceholder: { zh: "期刊或会议", en: "Venue or journal" },
  libraryExportBib: { zh: "导出 .bib", en: "Export .bib" },
  libraryExportRis: { zh: "导出 .ris", en: "Export .ris" },
  libraryImportFile: { zh: "导入文件", en: "Import file" },
  cancelShort: { zh: "取消", en: "Cancel" },
  libraryFindPaper: { zh: "查找论文", en: "Find paper" },
  libraryFindLink: { zh: "打开链接", en: "Find link" },
  libraryQuery: { zh: "DOI、标题、作者、关键词或公开链接", en: "DOI, title, author, keywords, or public URL" },
  libraryQuerySaved: { zh: "搜索已保存的资料，或粘贴公开链接", en: "Search saved material or paste a public URL" },
  libraryFindHint: { zh: "输入即可筛选已存资料。点「查找论文」可查询学术目录。", en: "Type to filter saved material. Select Find paper to search academic catalogs." },
  libraryFindLinkHint: { zh: "输入即可筛选已存资料。使用完整权限设备可按 DOI 或标题查找论文。", en: "Type to filter saved material. A full-access device can look up papers by DOI or title." },
  importMaterial: { zh: "导入资料", en: "Import material" },
  importPlaceholder: { zh: "粘贴论文链接、DOI 或微信转发内容", en: "Paste a paper link, DOI, or forwarded WeChat post" },
  importReadArticle: { zh: "读取公众号正文", en: "Read WeChat article" },
  importSaveBrief: { zh: "保存并解读", en: "Save and brief" },
  importSaveOnly: { zh: "仅保存", en: "Save only" },
  importBriefing: { zh: "正在保存、查找相关资料并准备解读…", en: "Saving, finding related material, and preparing a briefing…" },
  importSaving: { zh: "正在保存并查找相关资料…", en: "Saving and finding related material…" },
  importSaved: { zh: "已保存至知识库。", en: "Saved to the library." },
  importExisting: { zh: "知识库已有此资料，已保留原笔记。", en: "Already in the library. The existing note was kept." },
  files: { zh: "文件", en: "Files" },
  market: { zh: "插件市场", en: "Plugin marketplace" },
  marketPlugins: { zh: "插件", en: "Plugins" },
  marketPacks: { zh: "领域能力", en: "Domain packs" },
  marketPacksNote: { zh: "为会话安装可复用的领域方法和工作流程。", en: "Install reusable methods and workflows for conversations." },
  marketSearchPlaceholder: { zh: "搜索领域、方法或工具", en: "Search a field, method, or tool" },
  marketPluginsUnsupported: { zh: "当前主机版本未提供插件管理。", en: "This host version does not support plugin management." },
  wechatPlugin: { zh: "微信连接", en: "WeChat connection" },
  wechatPluginOpen: { zh: "打开微信连接", en: "Open WeChat connection" },
  scanQrAlt: { zh: "扫码内容", en: "Scan this code" },
  scanCodeLabel: { zh: "在页面上输入此码", en: "Enter this code on the page" },
  scanWaiting: { zh: "等待扫码…", en: "Waiting for the scan…" },
  scanStarting: { zh: "正在生成二维码…", en: "Generating the QR code…" },
  scanCancel: { zh: "取消", en: "Cancel" },
  scanExpired: { zh: "二维码已过期，请重新生成。", en: "That code expired — generate a new one." },
  scanDone: { zh: "已连接。", en: "Connected." },
  scanFailed: { zh: "连接失败，请重试。", en: "That did not connect; try again." },
  connectorInstalled: { zh: "已安装", en: "Installed" },
  connectorRemoved: { zh: "未安装", en: "Not installed" },
  connectorConfigured: { zh: "已配置", en: "Configured" },
  connectorNotConfigured: { zh: "未配置", en: "Not configured" },
  connectorConnected: { zh: "已连接账号", en: "Account connected" },
  connectorNotConnected: { zh: "未连接账号", en: "No account connected" },
  connectorInstallFirst: { zh: "先在插件市场安装这个插件，再回来配置。", en: "Install this plugin from the market first, then come back to configure it." },
  connectorSave: { zh: "保存并验证", en: "Save and verify" },
  connectorSaving: { zh: "正在保存并验证…", en: "Saving and verifying…" },
  connectorRemove: { zh: "移除", en: "Remove" },
  connectorNone: { zh: "无", en: "none" },
  connectorInstall: { zh: "安装插件", en: "Install plugin" },
  connectorUninstall: { zh: "卸载插件", en: "Uninstall plugin" },
  connectorUninstallConfirm: { zh: "卸载「{name}」？已保存的凭据会保留，重新安装后可继续使用。", en: "Uninstall {name}? Saved credentials stay on this host and work again after reinstalling." },
  connectorInstalledMsg: { zh: "「{name}」已安装。", en: "{name} is installed." },
  // Usage: what was spent, and the runs that spent it.
  usageTabOverview: { zh: "总览", en: "Overview" },
  usageTabRequests: { zh: "请求", en: "Requests" },
  usageLoading: { zh: "正在读取……", en: "Loading…" },
  usageToday: { zh: "今天", en: "Today" },
  usageAllTime: { zh: "累计记录", en: "All recorded" },
  usageConversations: { zh: "会话数", en: "Conversations" },
  usageRuns: { zh: "{n} 次运行", en: "{n} runs" },
  usageRunsTotal: { zh: "共 {n} 次运行", en: "{n} runs in all" },
  usageBasisOverview: {
    zh: "只统计已完成运行记录下来的用量，含复核运行。没有上报用量的运行会被计数，但成本与 tokens 未知；这里不做任何估算。今天指本机的自然日。",
    en: "Recorded usage from completed runs on this host, review runs included. A run that reported nothing is counted, but its cost and tokens are unknown; nothing is estimated. Today is this host's calendar day.",
  },
  usageBasisRequests: {
    zh: "按结束时间排列，最新在前，因为结束才是记账的时刻。仍在进行中的运行会列出，但在结束前不计入任何合计。没有金额的运行，成本只是下限。",
    en: "Runs by their end time, newest first, because ending is when a run is charged. A run still going is listed and counts toward no total until it ends. Where a harness reports no dollars, the cost is a lower bound.",
  },
  usageTokens: { zh: "tokens", en: "tokens" },
  usageCached: { zh: "缓存", en: "cached" },
  usageCachedShort: { zh: "缓存读取", en: "cache read" },
  usageByConversation: { zh: "花得最多的会话", en: "Most expensive conversations" },
  usageNoRuns: { zh: "还没有已完成的运行。", en: "No completed runs yet." },
  usageCostUnknownN: { zh: "{n} 次未知成本", en: "{n} with unknown cost" },
  usageUnreportedN: { zh: "{n} 次未上报", en: "{n} unreported" },
  usagePartialN: { zh: "{n} 次部分被拒", en: "{n} partly rejected" },
  usageWarnRunning: { zh: "{n} 次运行仍在进行，结束后才计入合计。", en: "{n} runs are still going and join the totals when they end." },
  usageWarnUnreported: { zh: "{n} 次运行没有上报用量：它们的成本和 tokens 是未知，不是 0，也不在这些合计里。", en: "{n} runs reported no usage: their cost and tokens are unknown, not zero, and are in none of these totals." },
  usageWarnLegacy: { zh: "{n} 次早期运行没有上报状态记录：数值已计入，但完整性未知。", en: "{n} older runs predate the reporting flags: their values are included, but their completeness is unknown." },
  usageWarnPartial: { zh: "{n} 次运行有部分上报被判为异常而丢弃，合计只含被接受的部分。", en: "{n} runs had some reported values rejected as implausible; the totals hold only what was accepted." },
  usageWarnNoCost: { zh: "{n} 次运行报了 tokens 但没有美元金额（例如订阅制）：tokens 已计入，金额只是下限。", en: "{n} runs reported tokens but no dollars, as a subscription harness does: the tokens count, and the dollar total is a lower bound." },
  usageWarnTruncated: { zh: "只扫描了最新的 {n} 条运行记录，更早的花费不在其中。", en: "Only the newest {n} run rows were read; older spend is not included." },
  usageWarnRoots: { zh: "按记录成本列出前 {n} 个会话，共 {total} 个。", en: "Showing the top {n} of {total} conversations by recorded cost." },
  usageCapTitle: { zh: "每日上限", en: "Daily cap" },
  usageCapLeft: { zh: "今日还剩 {left}（上限 {limit}，已用 {spent}），{at} 重置。", en: "{left} left today of {limit}, spent {spent}; it resets at {at}." },
  usageCapReached: { zh: "今日 {spent} 已用满 {limit} 的上限，新运行要等到 {at}。", en: "{spent} of {limit} spent today: new runs wait until {at}." },
  usageCapHolds: { zh: "其中 {held} 是为 {n} 次成本未知的运行预留的上限，{reserved} 是仍在进行中的运行占用的额度。预留是上限，不是账单。", en: "Of that, {held} is held for {n} runs with unknown cost and {reserved} is reserved by runs in flight. A hold is a ceiling, not a bill." },
  usageCapOff: { zh: "每日上限未开启（设置 VICBOT_DAILY_CAP 可在记录金额达到上限时停掉新运行）。", en: "The daily cap is off; set VICBOT_DAILY_CAP to stop new runs at a recorded dollar limit." },
  usageCapBroken: { zh: "每日上限的配置有问题：{problem}", en: "The daily cap is misconfigured: {problem}" },
  usageCapTruncated: { zh: "今日扫描触到记录上限，无法证明今天的总额，因此不再放行新运行。", en: "The day scan hit its row cap, so it cannot prove today's total and admits no new runs." },
  usagePeriodDay: { zh: "今天", en: "Today" },
  usagePeriodWeek: { zh: "近 7 天", en: "7 days" },
  usagePeriodMonth: { zh: "近 30 天", en: "30 days" },
  usagePeriodAll: { zh: "全部", en: "All" },
  usageSearch: { zh: "搜索会话、引擎或模型", en: "Search conversations, engines, models" },
  usageExport: { zh: "导出 CSV", en: "Export CSV" },
  usageAnyHarness: { zh: "全部引擎", en: "All engines" },
  usageAnyOutcome: { zh: "全部结果", en: "All outcomes" },
  usageWindowCost: { zh: "这段时间的花费", en: "Cost in this window" },
  usageWindowCostFloor: { zh: "≥ $0", en: "≥ $0" },
  usageWindowRuns: { zh: "完成的运行", en: "Completed runs" },
  usageWindowCompleted: { zh: "全部已结束", en: "all finished" },
  usageRunningN: { zh: "{n} 次仍在进行", en: "{n} still going" },
  usageWindowVerdict: { zh: "通过", en: "Passed" },
  usageWindowVerdictMeta: { zh: "结果为 pass 的运行", en: "runs that ended with pass" },
  usageWindowUnknown: { zh: "成本未知", en: "Cost unknown" },
  usageWindowUnknownMeta: { zh: "报了 tokens 但没有金额", en: "tokens reported, dollars not" },
  usageRunning: { zh: "进行中", en: "running" },
  usageNoDollars: { zh: "无金额", en: "no dollars" },
  usageLegacyCost: { zh: "早期记录", en: "legacy cost" },
  usageNoUsage: { zh: "未上报用量", en: "usage not reported" },
  usageLegacy: { zh: "早期运行", en: "legacy run" },
  usagePartial: { zh: "部分被拒", en: "partly rejected" },
  usageNoOutcome: { zh: "无结果", en: "no outcome" },
  usageColTime: { zh: "时间", en: "Time" },
  usageColConversation: { zh: "会话", en: "Conversation" },
  usageColEngine: { zh: "引擎 · 模型", en: "Engine · model" },
  usageColTokens: { zh: "in / out / 缓存", en: "in / out / cache" },
  usageColCost: { zh: "花费", en: "Cost" },
  usageColLength: { zh: "用时", en: "Length" },
  usageColState: { zh: "结果", en: "Outcome" },
  usageShowing: { zh: "已列出 {n} 条，符合条件 {total} 条，这段时间共 {all} 条。", en: "Showing {n} of {total} matching rows; the window holds {all}." },
  usageShowMore: { zh: "再看 {n} 条", en: "Show {n} more" },
  usageNoMatch: { zh: "没有符合筛选条件的运行。", en: "No run matches these filters." },
  usageNoRunsWindow: { zh: "这段时间还没有运行。", en: "No run ended in this window." },
  // Concepts: the derived graph over what the person saved and discussed.
  kgTabSources: { zh: "文献", en: "Sources" },
  kgTabConcepts: { zh: "概念", en: "Concepts" },
  kgSearch: { zh: "搜索概念", en: "Search concepts" },
  kgSortRecent: { zh: "最近活跃", en: "Recently active" },
  kgSortCount: { zh: "提及最多", en: "Most mentioned" },
  kgSortLabel: { zh: "按名称", en: "A to Z" },
  kgRebuild: { zh: "从我的记录重建", en: "Rebuild from my records" },
  kgRebuilding: { zh: "正在扫描……", en: "Reading your records…" },
  kgRebuilt: { zh: "已扫描 {a} 条记录，写入 {n} 次提及。", en: "Read {a} records and recorded {n} mentions." },
  kgShowCandidates: { zh: "显示自动候选", en: "Show extracted candidates" },
  kgHideCandidates: { zh: "只看我确认的", en: "Only what I confirmed" },
  kgEmpty: { zh: "还没有确认的概念", en: "No confirmed concepts yet" },
  kgEmptyAll: { zh: "记录里还没有出现可用的候选：先在对话里聊点什么，或者点上面的重建。", en: "Nothing usable has appeared yet: have a conversation, or press Rebuild above." },
  kgEmptyHint: { zh: "每次回答下方都会给出最多 10 个候选，你选中的才会进到这里。机器自己提取的只算候选，不算你的判断。", en: "Every answer offers up to ten candidates, and only what you pick lands here. What the machine extracts on its own stays a candidate, never a claim." },
  kgCandidatesNote: { zh: "另有 {n} 个自动提取的候选，尚未确认。", en: "{n} automatically extracted candidates are waiting for confirmation." },
  kgCandidates: { zh: "{n} 个待确认候选", en: "{n} candidates" },
  kgTotal: { zh: "{n} 个概念", en: "{n} concepts" },
  kgGenerated: { zh: "{at} 重建", en: "rebuilt {at}" },
  kgPinned: { zh: "置顶", en: "Pinned" },
  kgUnconfirmed: { zh: "候选", en: "Candidate" },
  kgCountTasks: { zh: "{n} 个会话", en: "{n} conversations" },
  kgCountLibrary: { zh: "{n} 条文献", en: "{n} saved sources" },
  kgCountNotes: { zh: "{n} 条记忆", en: "{n} notes" },
  kgCountOne: { zh: "{n}", en: "{n}" },
  kgCountNone: { zh: "还没有记录提到它", en: "No record mentions it yet" },
  kgConfirm: { zh: "确认", en: "Confirm" },
  kgHide: { zh: "隐藏", en: "Hide" },
  kgCountMentions: { zh: "共 {n} 次提及", en: "{n} mentions" },
  kgConfirmed: { zh: "已确认", en: "confirmed" },
  kgFirstSeen: { zh: "{at} 起", en: "since {at}" },
  kgNotes: { zh: "来自哪条记忆", en: "From memory" },
  kgConversations: { zh: "来自哪些会话", en: "From conversations" },
  kgLibrary: { zh: "来自哪些文献", en: "From saved sources" },
  kgNoNotes: { zh: "没有记忆提到它。", en: "No note mentions it." },
  kgNoConversations: { zh: "没有会话提到它。", en: "No conversation mentions it." },
  kgNoLibrary: { zh: "没有保存的文献提到它。", en: "No saved source mentions it." },
  kgRelated: { zh: "关联概念", en: "Related concepts" },
  kgRelatedHint: { zh: "同一份记录里同时出现的概念，数字是共同出现的记录数。", en: "Concepts that share records with this one; the number is how many records mention both." },
  kgNoRelated: { zh: "还没有别的已确认概念和它同时出现。把候选确认之后，它们会出现在这里。", en: "No other confirmed concept shares a record with it yet; confirming candidates brings them in." },
  kgTogether: { zh: "同时出现在 {n} 份记录", en: "in {n} records" },
  kgTimeline: { zh: "时间线", en: "Over time" },
  kgNoTimeline: { zh: "还没有时间数据。", en: "No dated mentions yet." },
  kgUnfinished: { zh: "提到它但还没结论的会话", en: "Mentioned, not finished" },
  kgUnfinishedHint: { zh: "这些会话提到过它，但还没结束：这大概就是你对这个主题欠下的账。", en: "These conversations mention it without finishing, which is roughly the work still owed to it." },
  kgNoOpen: { zh: "没有正在进行的会话提到它。", en: "No conversation in progress mentions it." },
  kgMore: { zh: "展开其余 {n} 条", en: "Show {n} more" },
  kgLess: { zh: "收起", en: "Show less" },
  kgLoading: { zh: "正在读取……", en: "Loading…" },
  kgSourceTask: { zh: "会话", en: "conversation" },
  kgSourceNote: { zh: "记忆", en: "memory" },
  kgSourceLibrary: { zh: "文献", en: "saved source" },
  kgBack: { zh: "返回", en: "Back" },
  kwReview: { zh: "查看 {n} 个候选概念", en: "Review {n} suggested concepts" },
  jumpLatest: { zh: "回到最新消息", en: "Jump to latest message" },
  kwTitle: { zh: "这一轮出现的概念", en: "Concepts in this round" },
  kwChosen: { zh: "已选 {n} 个", en: "{n} selected" },
  kwCustom: { zh: "补充关键词，用逗号分隔", en: "Add your own, comma separated" },
  kwSave: { zh: "记下", en: "Record" },
  kwSkip: { zh: "跳过", en: "Skip" },
  kwSaving: { zh: "正在记录……", en: "Recording…" },
  kwSaved: { zh: "已记下 {n} 个概念", en: "Recorded {n} concepts" },
  kwSkipped: { zh: "已跳过", en: "Skipped" },
  kwNote: { zh: "点选或手动添加的概念将优先用于关联。", en: "Concepts you pick or add get more weight." },
  publicUrlLabel: { zh: "公网地址", en: "Public address" },
  publicUrlInput: { zh: "服务商能访问到的地址", en: "The address the provider reaches" },
  publicUrlPlaceholder: { zh: "例如 https://vicbot.example.com", en: "e.g. https://vicbot.example.com" },
  publicUrlSave: { zh: "保存地址", en: "Save address" },
  publicUrlSaving: { zh: "正在保存…", en: "Saving…" },
  publicUrlLoopback: { zh: "当前用的是 {url}，只有这台机器自己访问得到，飞书和 X 的服务器打不过来。填本机的公网地址、你的 VPS，或者在前面套一层隧道（Cloudflare Tunnel、Tailscale Funnel、frp 皆可）；保存后下面的回调地址会自动跟着变。", en: "The address in use is {url}, which only this machine can reach, so a Feishu or X server cannot dial it. Enter this machine's public address, your VPS, or put a tunnel in front (Cloudflare Tunnel, Tailscale Funnel, frp all work); the callback URLs below follow what you save." },
  publicUrlLoopbackError: { zh: "127.0.0.1 只有这台机器自己访问得到，服务商服务器打过来必然失败。请填公网地址，或在前面加一层隧道。", en: "127.0.0.1 is only reachable from this machine, so a provider's server cannot call it. Enter a public address, or put a tunnel in front." },
  publicUrlNeedsHttps: { zh: "X 只接受 https 回调地址，http 会在授权时被拒绝。请填 https 域名，或在前面套一层隧道（Cloudflare Tunnel、Tailscale Funnel、frp）。", en: "X accepts only an https redirect URI; a plain-http one is rejected at authorisation time. Use an https domain, or put a tunnel in front (Cloudflare Tunnel, Tailscale Funnel, frp)." },
  publicUrlPrivate: { zh: "当前用的是 {url}，属于内网地址（10./172.16–31./192.168./169.254.），外网访问不到。如果前面有隧道或反向代理，请填那个对外的域名。", en: "The address in use is {url}, a private address (10.x, 172.16–31.x, 192.168.x, 169.254.x) the internet cannot reach. If a tunnel or reverse proxy is in front, enter that public hostname instead." },
  publicUrlPinned: { zh: "地址由环境变量 VICBOT_PUBLIC_URL 指定，页面上的修改不会生效。", en: "The address comes from VICBOT_PUBLIC_URL, so editing it here has no effect." },
  feishuCreateApp: { zh: "打开飞书开放平台创建应用 →", en: "Create an app on the Feishu open platform →" },
  xCreateApp: { zh: "打开 X 开发者后台创建应用 →", en: "Create an app in the X developer portal →" },
  feishuNeedsApp: { zh: "飞书的机器人本身就是一个应用，所以要先建应用：在飞书开放平台新建自建应用、开启机器人能力，把 App ID 和 App Secret 填到上面的表单并保存，这个按钮随后就能扫码绑定你的账号。", en: "A Feishu bot is an app, so the app has to exist first: create a custom app on the Feishu open platform, enable its bot capability, then save its App ID and App Secret in the form above. This button then binds your account by scanning." },
  xNeedsClient: { zh: "先在 X 开发者后台建一个 OAuth 2.0 应用（公开客户端即可），把 Client ID 填到上面的表单并保存，这个按钮随后就能扫码授权。", en: "Create an OAuth 2.0 app in the X developer portal (a public client is enough) and save its client id in the form above; this button then authorizes by scanning." },
  // The daemon reports "what is missing" in English for the CLI and the log; the page translates the
  // states it knows and shows anything else verbatim.
  problemFeishuVerification: { zh: "保存验证令牌或加密密钥之前，飞书的事件一律会被拒绝。", en: "Feishu will not be accepted until a verification token or encrypt key is saved." },
  problemXClient: { zh: "填入 OAuth 2.0 客户端 ID，然后扫码连接账号。", en: "Set an OAuth 2.0 client id, then connect the account by scanning." },
  problemXNoAccount: { zh: "客户端已保存，还没有连接账号。", en: "Approved client, no account connected yet." },
  problemTelegramToken: { zh: "填入 @BotFather 给的机器人 Token 才能启动桥接。", en: "Add a bot token from @BotFather to start the bridge." },
  problemTelegramChat: { zh: "桥接至少需要一个私聊会话，扫码即可连接你的。", en: "The bridge needs at least one private chat; scan the QR to connect yours." },
  connectorRemovedMsg: { zh: "「{name}」已卸载。", en: "{name} is uninstalled." },
  telegramPluginTitle: { zh: "Telegram", en: "Telegram" },
  telegramPluginDesc: { zh: "把 Telegram 私聊接成工作会话：发任务、收报告、回答卡片，也能接收定时提醒。", en: "Turn a private Telegram chat into a working conversation: send tasks, receive reports, answer cards and take scheduled reminders." },
  telegramPluginOpen: { zh: "打开 Telegram", en: "Open Telegram" },
  telegramPageIntro: { zh: "先填 @BotFather 给的机器人令牌，再扫码连接你自己的私聊。", en: "Add the bot token from @BotFather, then scan to connect your own private chat." },
  telegramTokenLabel: { zh: "机器人令牌", en: "Bot token" },
  telegramBotFather: { zh: "在 Telegram 里找 @BotFather → /newbot，把得到的令牌粘贴到这里。令牌只保存在本机并加密，不会回传。", en: "In Telegram, open @BotFather → /newbot and paste the token it gives you here. It is sealed on this host and never returned by the API." },
  telegramScan: { zh: "扫码连接聊天", en: "Scan to connect a chat" },
  telegramScanHint: { zh: "用手机相机扫码，Telegram 会打开与机器人的对话，按下「开始」即完成连接。", en: "Scan with the phone camera: Telegram opens the chat with your bot, and pressing Start connects it." },
  telegramChats: { zh: "已连接聊天", en: "Connected chats" },
  telegramNoChats: { zh: "还没有连接任何聊天。", en: "No chat is connected yet." },
  telegramPrivateChat: { zh: "私聊", en: "private chat" },
  telegramGroupChat: { zh: "群聊（不会被服务）", en: "group (never served)" },
  telegramRemoveConfirm: { zh: "断开聊天 {id}？它之后发来的消息不会再被处理。", en: "Disconnect chat {id}? Its messages will no longer be handled." },
  telegramStatBot: { zh: "机器人", en: "Bot" },
  telegramStatChats: { zh: "聊天数", en: "Chats" },
  feishuPluginTitle: { zh: "飞书", en: "Feishu" },
  feishuPluginDesc: { zh: "把飞书接成工作会话：事件回调收消息，开放平台发回复；扫码绑定后即可直接对话。", en: "Connect Feishu as a working conversation: events bring messages in, the open platform sends replies out, and one scan binds your account." },
  feishuPluginOpen: { zh: "打开飞书", en: "Open Feishu" },
  feishuPageIntro: { zh: "在飞书开放平台建一个自建应用，开启机器人能力，填入应用凭证与回调地址。", en: "Create a custom app on the Feishu open platform, enable its bot capability, and fill in its credentials and callback URLs here." },
  feishuAppId: { zh: "App ID", en: "App ID" },
  feishuAppSecret: { zh: "App Secret", en: "App secret" },
  feishuVerifyToken: { zh: "Verification Token（可选）", en: "Verification token (optional)" },
  feishuEncryptKey: { zh: "Encrypt Key（可选）", en: "Encrypt key (optional)" },
  // Saving proves the app credentials; it does not bind a person, which is the scan below.
  feishuSaveApp: { zh: "保存并验证应用", en: "Save and verify app" },
  feishuWebhook: { zh: "事件订阅地址", en: "Event subscription URL" },
  feishuRedirect: { zh: "重定向 URL（扫码后跳回）", en: "Redirect URL (after the scan)" },
  feishuSetupHint: { zh: "把事件订阅地址填到开放平台的「事件与回调」，并订阅 im.message.receive_v1；把扫码回调地址填到「安全设置 → 重定向 URL」。没有 Verification Token 或 Encrypt Key 时，本机不会接受任何事件。", en: "Put the event URL under Events and Callbacks and subscribe to im.message.receive_v1; put the redirect URL under Security Settings → Redirect URLs. Without a verification token or encrypt key this host accepts no events at all." },
  feishuScan: { zh: "扫码绑定我的飞书账号", en: "Scan to bind my Feishu account" },
  feishuScanHint: { zh: "用飞书扫码并在手机上批准，只有被绑定的账号能与 VicBot 对话。", en: "Scan with Feishu and approve on the phone; only a bound account can talk to VicBot." },
  feishuUsers: { zh: "已绑定账号", en: "Bound accounts" },
  feishuNoUsers: { zh: "还没有绑定任何账号。", en: "No account is bound yet." },
  feishuUnbind: { zh: "解除绑定", en: "Unbind" },
  feishuBot: { zh: "机器人：{name}", en: "Bot: {name}" },
  feishuStatBot: { zh: "机器人", en: "Bot" },
  feishuStatUsers: { zh: "绑定账号", en: "Bound" },
  xPluginTitle: { zh: "X", en: "X" },
  xPluginDesc: { zh: "授权一个 X 账号，让 VicBot 发帖并读取该账号的近期内容。收不到私信或提及：那需要付费 API。", en: "Authorize an X account so VicBot can post and read its recent posts. It does not read DMs or mentions — those need a paid API tier." },
  xPluginOpen: { zh: "打开 X", en: "Open X" },
  xPageIntro: { zh: "在 X 开发者后台建一个 OAuth 2.0 应用（公开客户端即可），把回调地址填进去，然后扫码授权。", en: "Create an OAuth 2.0 app in the X developer portal (a public client is enough), register the callback URL there, then scan to authorize." },
  xClientId: { zh: "Client ID", en: "Client ID" },
  xClientSecret: { zh: "Client Secret（可选）", en: "Client secret (optional)" },
  xCallback: { zh: "回调地址", en: "Callback URL" },
  xSetupHint: { zh: "回调地址必须与开发者后台登记的完全一致；只勾选 tweet.read、tweet.write、users.read 与 offline.access。", en: "The callback must match the one registered in the portal exactly; enable only tweet.read, tweet.write, users.read and offline.access." },
  xScan: { zh: "扫码授权 X 账号", en: "Scan to authorize an X account" },
  xScanHint: { zh: "用手机扫码并在 X 里批准，授权码会回到本机。", en: "Scan with the phone and approve in X; the code comes back to this host." },
  xPostLabel: { zh: "发一条帖子", en: "Post something" },
  xPostPlaceholder: { zh: "要发到 X 的内容", en: "What to post on X" },
  xPostSend: { zh: "发送到 X", en: "Post to X" },
  xPosting: { zh: "正在发送…", en: "Posting…" },
  xPosted: { zh: "已发布：", en: "Posted:" },
  xDisconnect: { zh: "断开账号", en: "Disconnect account" },
  xDisconnectConfirm: { zh: "断开这个 X 账号？之后无法再发帖，重新扫码即可恢复。", en: "Disconnect this X account? Posting stops until you scan again." },
  xStatAccount: { zh: "账号", en: "Account" },
  xStatPosting: { zh: "发帖", en: "Posting" },
  marketBack: { zh: "← 插件市场", en: "← Plugin marketplace" },
  wechatPluginDescription: { zh: "通过微信与 VicBot 对话，或将公众号文章转入知识库。", en: "Chat with VicBot from WeChat or forward articles to your library." },
  wechatPluginInstalled: { zh: "已安装", en: "Installed" },
  wechatPluginRemoved: { zh: "未安装", en: "Not installed" },
  wechatPluginInstall: { zh: "安装微信插件", en: "Install WeChat" },
  wechatPluginUninstall: { zh: "卸载微信插件", en: "Uninstall WeChat" },
  wechatPluginConfirm: { zh: "卸载会停止所有微信连接。账号配置会保留，重新安装时可继续使用。", en: "Uninstalling stops all WeChat connections. Account settings are kept for reinstallation." },
  wechatPluginConfigured: { zh: "已配置", en: "Configured" },
  wechatPluginUnconfigured: { zh: "待配置", en: "Setup needed" },
  wechatOfficial: { zh: "微信公众号", en: "Official Account" },
  wechatCustomer: { zh: "微信客服", en: "WeChat Customer Service" },
  wechatPersonal: { zh: "个人微信", en: "Personal WeChat" },
  wechatPairTitle: { zh: "绑定微信客服", en: "Pair WeChat Customer Service" },
  wechatPairGenerate: { zh: "生成绑定二维码", en: "Generate pairing QR code" },
  wechatPairQr: { zh: "微信绑定二维码", en: "WeChat pairing QR code" },
  wechatPairScan: { zh: "请用微信扫一扫，并在 {time} 前打开客服会话。", en: "Scan with WeChat and open the customer service chat by {time}." },
  wechatPaired: { zh: "已绑定，可以在 VicBot 客服会话里发消息。", en: "Linked. You can message VicBot in the customer service chat." },
  wechatUnpaired: { zh: "请生成二维码，用微信扫码绑定。", en: "Generate a QR code and scan it with WeChat." },
  spend: { zh: "用量", en: "Usage" },
  status: { zh: "系统状态", en: "Status" },
  devices: { zh: "设备管理", en: "Devices" },
  deviceCurrentHost: { zh: "当前主机", en: "Current host" },
  deviceList: { zh: "已配对设备", en: "Paired devices" },
  devicePair: { zh: "配对新设备", en: "Pair a device" },
  deviceAccess: { zh: "访问权限", en: "Access level" },
  deviceAddresses: { zh: "主机地址", en: "Host addresses" },
  deviceSwitchHost: { zh: "切换主机", en: "Switch host" },
  deviceDirectAccount: { zh: "手机直连账号", en: "Direct connection account" },
  deviceUsername: { zh: "用户名", en: "Username" },
  devicePassword: { zh: "密码", en: "Password" },
  deviceSaveAccount: { zh: "保存账号", en: "Save account" },
  deviceRevoke: { zh: "撤销访问", en: "Revoke access" },
  deviceRevoked: { zh: "已撤销访问", en: "Access revoked" },
  deviceLastSeen: { zh: "最近使用：{time}", en: "Last seen: {time}" },
  deviceNeverSeen: { zh: "尚未连接", en: "Never connected" },
  deviceEmpty: { zh: "暂无配对设备。", en: "No paired devices." },
  deviceUnreachable: { zh: "手机不可达", en: "Unreachable from phone" },
  devicePairQr: { zh: "设备配对二维码", en: "Device pairing QR code" },
  devicePairCode: { zh: "生成配对链接及二维码", en: "Create pairing link and QR code" },
  deviceScopeStandard: { zh: "标准（推荐）", en: "Standard (recommended)" },
  deviceScopeNotify: { zh: "仅通知", en: "Notify" },
  deviceScopeFull: { zh: "完整权限", en: "Full access" },
  hostConnect: { zh: "主机连接", en: "Host" },
  installApp: { zh: "安装应用", en: "Install app" },
  feedback: { zh: "反馈", en: "Feedback" },
  search: { zh: "搜索", en: "Search" },
  searchPlaceholder: { zh: "搜索对话、消息和知识库", en: "Search conversations, messages and Library" },
  details: { zh: "详情", en: "Details" },
  mail: { zh: "邮箱", en: "Mail" },
  mailInstalled: { zh: "已安装", en: "Installed" },
  mailNotInstalled: { zh: "未安装", en: "Not installed" },
  mailDesc: { zh: "接入 QQ 邮箱、Gmail、Outlook 或任意 IMAP 邮箱。安装后 VicBot 可以读取、搜索、标记、移动和发送邮件。邮件内容会被当作不可信资料，不执行链接和脚本。", en: "Connect QQ Mail, Gmail, Outlook or any IMAP mailbox. Once installed, VicBot can read, search, mark, move and send mail. Message content is treated as untrusted data; links and scripts are never executed." },
  mailAccounts: { zh: "邮箱账户", en: "Accounts" },
  mailNoAccounts: { zh: "还没有账户。", en: "No accounts yet." },
  mailProvider: { zh: "服务商", en: "Provider" },
  mailProviderQq: { zh: "QQ 邮箱（授权码）", en: "QQ Mail (authorization code)" },
  mailProviderGmail: { zh: "Gmail", en: "Gmail" },
  mailProviderProton: { zh: "Proton Mail（Bridge）", en: "Proton Mail (Bridge)" },
  mailProviderNet163: { zh: "163 邮箱", en: "163 Mail" },
  mailProviderNet126: { zh: "126 邮箱", en: "126 Mail" },
  mailProviderOutlook: { zh: "Outlook / Microsoft 365", en: "Outlook / Microsoft 365" },
  mailProviderCustom: { zh: "自定义 IMAP", en: "Custom IMAP" },
  mailEmail: { zh: "邮箱地址", en: "Email address" },
  mailSecret: { zh: "授权码 / 应用专用密码", en: "Authorization code / app password" },
  mailSecretQQ: { zh: "QQ 邮箱需要开启 IMAP 并使用授权码，不是登录密码。", en: "QQ Mail needs IMAP enabled and an authorization code, not the login password." },
  mailSecretGmail: { zh: "Gmail 需要两步验证后生成的应用专用密码。", en: "Gmail needs an app password created after enabling two-step verification." },
  mailSecretNet: { zh: "163/126 需要开启 IMAP/SMTP 并使用客户端授权密码。", en: "163/126 need IMAP/SMTP enabled and a client authorization password." },
  mailQqHint: { zh: "扫码连接的是腾讯 Agent Mail（微信 Agent 邮箱），腾讯会为它分配一个独立地址，不是你的 QQ 邮箱。要读自己的 QQ 邮箱，请用上面的授权码方式。", en: "Scanning connects Tencent Agent Mail (the WeChat agent mailbox), which Tencent assigns its own address — it is not your QQ Mail inbox. To read your own QQ Mail, use the authorization code instead." },
  mailScanTitle: { zh: "扫码连接", en: "Connect by scanning" },
  mailScanHint: { zh: "扫码后手机会打开对应的授权页，确认即完成连接，不必手输密码。", en: "Scanning opens the provider's own approval page on your phone; approving it connects the account without typing a password." },
  mailScanAgent: { zh: "扫码授权 Agent Mail", en: "Scan for Agent Mail" },
  mailScanAgentHint: { zh: "用微信扫码授权腾讯 Agent Mail；它使用腾讯分配的独立地址。", en: "Scan with WeChat to authorize Tencent Agent Mail, which uses an address Tencent assigns." },
  mailScanOutlook: { zh: "扫码登录 Outlook", en: "Scan to sign in to Outlook" },
  mailScanOutlookHint: { zh: "扫码后用手机浏览器打开微软登录页，输入显示的验证码并批准。", en: "Scan, open Microsoft's sign-in page on the phone, then enter the code shown and approve." },
  mailScanOutlookNeedsApp: { zh: "还缺一个 Azure 应用（客户端）ID：微软的设备码登录必须先有一个应用，下面填一次即可，不用改环境变量也不用重启。", en: "An Azure application (client) id is still missing: Microsoft's device-code sign-in needs an app to start from. Fill it in below once — no environment variable and no restart." },
  mailOutlookApp: { zh: "Outlook 应用", en: "Outlook app" },
  mailOutlookClientHint: { zh: "在 Azure 门户注册一个应用：Microsoft Entra ID → 应用注册 → 新注册；再到「身份验证」把「允许公共客户端流」设为是；在「API 权限」加上 User.Read、Mail.ReadWrite、Mail.Send、Calendars.ReadWrite；最后复制「应用程序(客户端) ID」。", en: "Register an app in the Azure portal: Microsoft Entra ID → App registrations → New registration. Then set Authentication → Allow public client flows to Yes, add User.Read, Mail.ReadWrite, Mail.Send and Calendars.ReadWrite under API permissions, and copy the Application (client) ID." },
  mailOutlookClientLabel: { zh: "应用程序（客户端）ID", en: "Application (client) ID" },
  mailOutlookClientSave: { zh: "保存并启用扫码", en: "Save and enable scanning" },
  mailOutlookClientEmpty: { zh: "先填一个客户端 ID。", en: "Enter a client id first." },
  mailOutlookCreateApp: { zh: "打开 Azure 门户注册应用 →", en: "Register an app in the Azure portal →" },
  mailSecretProton: { zh: "Proton Mail 通过本机的 Proton Mail Bridge 收发（需要付费方案）。密码填 Bridge 显示的密码，不是 Proton 账户密码；端口保持 1143 / 1025。", en: "Proton Mail is reached through Proton Mail Bridge on this host (a paid plan). Use the password Bridge shows, not your Proton password, and keep Bridge's ports 1143 / 1025." },
  mailOutlookNote: { zh: "Outlook 使用 vic outlook login 的 Microsoft Graph 登录，不保存密码。", en: "Outlook uses the Microsoft Graph sign-in from vic outlook login and stores no password." },
  mailName: { zh: "显示名称（可选）", en: "Label (optional)" },
  mailImapHost: { zh: "IMAP 主机", en: "IMAP host" },
  mailSmtpHost: { zh: "SMTP 主机", en: "SMTP host" },
  mailAdd: { zh: "添加账户", en: "Add account" },
  mailTest: { zh: "测试", en: "Test" },
  mailRemove: { zh: "移除", en: "Remove" },
  mailTestOk: { zh: "连接正常", en: "Connection works" },
  mailAdded: { zh: "账户已添加", en: "Account added" },
  mailFailed: { zh: "操作失败：{why}", en: "That failed: {why}" },
  mailCustomHosts: { zh: "自定义服务商需要填写 IMAP 和 SMTP 主机。", en: "A custom provider needs IMAP and SMTP hosts." },
  decisions: { zh: "待决策", en: "Decisions" },
  decisionOpenDetails: { zh: "查看待决策事项详情：{title}", en: "Open decision details: {title}" },
  decisionCount: { zh: "有 {n} 项待处理", en: "Pending decisions: {n}" },
  decisionLoading: { zh: "正在加载待决策事项…", en: "Loading decisions…" },
  decisionUnavailable: { zh: "当前 VicBot 主机暂不支持待决策队列。升级后请重启主机。", en: "This host does not support the decision queue yet. Restart VicBot after upgrading." },
  decisionEmpty: { zh: "暂无待处理事项。", en: "Nothing is waiting for you." },
  decisionRecent: { zh: "最近处理", en: "Recently closed" },
  decisionRecentCount: { zh: "最近处理（{n}）", en: "Recently closed ({n})" },
  decisionAdd: { zh: "添加自己的决策", en: "Add your own decision" },
  decisionTitle: { zh: "需要决定什么？", en: "What needs deciding?" },
  decisionContext: { zh: "背景（选填）", en: "Context (optional)" },
  decisionOptions: { zh: "选项，用逗号分隔（选填）", en: "Options, comma separated (optional)" },
  decisionAddToQueue: { zh: "添加到队列", en: "Add to queue" },
  decisionTitleRequired: { zh: "请填写需要决定的事项。", en: "Write what needs deciding." },
  decisionAdded: { zh: "已添加到队列末尾。", en: "Added to the bottom of your queue." },
  decisionManual: { zh: "我的决策", en: "Your decision" },
  decisionUntitled: { zh: "未命名的决策", en: "Untitled decision" },
  decisionCard: { zh: "待处理", en: "Needs attention" },
  decisionRoute: { zh: "选择处理方式", en: "Choose how to proceed" },
  decisionQuestion: { zh: "等待你的回答", en: "Needs your answer" },
  decisionApproval: { zh: "等待你的确认", en: "Needs your approval" },
  decisionBudget: { zh: "任务预算", en: "Task budget" },
  decisionBlocked: { zh: "任务已暂停", en: "Task paused" },
  decisionFailed: { zh: "任务未完成", en: "Task failed" },
  decisionContradiction: { zh: "记忆冲突", en: "Memory conflict" },
  decisionResult: { zh: "任务结果", en: "Task result" },
  decisionIdea: { zh: "想法", en: "Idea" },
  decisionProposal: { zh: "改进建议", en: "Improvement proposal" },
  decisionPlugin: { zh: "插件", en: "Plugin" },
  decisionTelemetry: { zh: "使用统计", en: "Usage statistics" },
  decisionUpdate: { zh: "软件更新", en: "Software update" },
  decisionSystem: { zh: "系统消息", en: "System message" },
  decisionSystemDetails: { zh: "查看系统详情", en: "View system details" },
  decisionConversation: { zh: "会话", en: "Conversation" },
  decisionOpenConversation: { zh: "打开会话「{title}」", en: "Open conversation: {title}" },
  decisionSince: { zh: "创建于 {time}", en: "Created {time}" },
  decisionAnswer: { zh: "回答", en: "Answer" },
  cardAnswered: { zh: "已回答", en: "Answered" },
  cardAnsweredAs: { zh: "已回答：{answer}", en: "Answered: {answer}" },
  cardExpired: { zh: "已不再需要。", en: "No longer needed." },
  cardAnswer: { zh: "回答", en: "Answer" },
  cardLocate: { zh: "确认放进哪个对话", en: "Confirm the conversation" },
  cardNotifyOnly: { zh: "只有标准或完全权限的设备可以回答这张卡片。", en: "Only a standard or full-scope device can answer this card." },
  cardAnswerHint: { zh: "回答会记入这段对话并发给 VicBot。请勿粘贴密码或一次性验证码。", en: "Answers are recorded in this conversation and sent to the bot. Do not paste passwords or one-time codes." },
  cardIrreversible: { zh: "“{label}” 不可撤销。要在这台设备上确认吗？", en: "“{label}” cannot be undone. Approve it from this device?" },
  decisionAnswerPlaceholder: { zh: "输入你的回答…", en: "Your answer…" },
  decisionAnswerFor: { zh: "回答「{title}」", en: "Answer: {title}" },
  decisionAnswered: { zh: "已提交回答。", en: "Answered." },
  decisionScopeCard: { zh: "请在拥有标准或完整权限的设备上处理此事项。", en: "Answer this on a device with standard or full access." },
  decisionIrreversible: { zh: "提交后无法撤销", en: "This answer cannot be undone" },
  decisionConfirm: { zh: "确认选择「{option}」？提交后无法撤销。", en: "Choose “{option}”? This answer cannot be undone." },
  decisionInput: { zh: "输入你的决定…", en: "Your decision…" },
  decisionInputFor: { zh: "为「{title}」记录决定", en: "Record a decision: {title}" },
  decisionRecord: { zh: "记录决定", en: "Record decision" },
  decisionRecorded: { zh: "决定已记录。", en: "Decision recorded." },
  decisionDismiss: { zh: "关闭事项", en: "Dismiss" },
  decisionDismissed: { zh: "已关闭，可在「最近处理」中查看。", en: "Dismissed. You can find it under Recently closed." },
  decisionClosed: { zh: "已关闭", en: "Dismissed" },
  decisionDecided: { zh: "已决定", en: "Decided" },
  decisionOutcome: { zh: "决定：{value}", en: "Decision: {value}" },
  decisionNoOutcome: { zh: "已关闭，未记录决定。", en: "Dismissed without a recorded decision." },
  decisionStar: { zh: "标为重要", en: "Mark important" },
  decisionUnstar: { zh: "取消重要标记", en: "Remove important mark" },
  decisionStarFor: { zh: "将「{title}」标为重要", en: "Mark {title} important" },
  decisionUnstarFor: { zh: "取消「{title}」的重要标记", en: "Unstar {title}" },
  decisionStarred: { zh: "已标为重要。", en: "Marked important." },
  decisionUnstarred: { zh: "已取消重要标记。", en: "No longer important." },
  decisionMoveUp: { zh: "上移", en: "Move up" },
  decisionMoveDown: { zh: "下移", en: "Move down" },
  decisionMoveUpFor: { zh: "上移「{title}」", en: "Move {title} up" },
  decisionMoveDownFor: { zh: "下移「{title}」", en: "Move {title} down" },
  decisionOrderSaved: { zh: "顺序已保存。", en: "Order saved." },
  decisionTruncated: { zh: "待处理事项较多，部分较早事项暂未显示。", en: "The queue reached its scan limit. Some older items are omitted." },
  decisionReadOnly: { zh: "此设备可查看队列并回答问题或审批请求。新增、排序和关闭事项需使用标准或完整权限的设备。", en: "This device can view the queue and answer questions or approval requests. Adding, reordering and closing decisions requires standard or full access." },
  decisionLoadFailed: { zh: "无法加载待决策事项。", en: "Could not load decisions." },
  decisionWriteFailed: { zh: "操作未完成。", en: "The action could not be completed." },
  aboutYou: { zh: "个人偏好", en: "About you" },
  appearance: { zh: "外观和语言", en: "Appearance and language" },
  settings: { zh: "设置", en: "Settings" },
  settingsGeneral: { zh: "常规", en: "General" },
  settingsEngines: { zh: "执行引擎", en: "Execution engines" },
  settingsMemory: { zh: "记忆", en: "Memory" },
  settingsPreferences: { zh: "个人设置", en: "Preferences" },
  settingsTools: { zh: "工作区工具", en: "Workspace tools" },
  settingsHost: { zh: "主机和设备", en: "Host and devices" },
  settingsDefaultEngine: { zh: "按任务指定引擎", en: "Task-specific overrides" },
  engineDiagnostic: { zh: "查看原因", en: "View details" },
  settingsTaskType: { zh: "任务类型", en: "Task type" },
  settingsEffort: { zh: "处理深度", en: "Effort" },
  settingsEnginePreference: { zh: "首选引擎", en: "Preference" },
  settingsEnginePreferenceHelp: { zh: "当前组合的专门设置；选择“自动”后使用角色默认。", en: "A specific choice for this combination; Automatic uses the role default." },
  settingsEngineEffective: { zh: "当前默认选择：{id}", en: "Current default: {id}" },
  settingsEngineNone: { zh: "暂无可用引擎", en: "No engine available" },
  settingsInstalledEngines: { zh: "已配置的引擎", en: "Configured engines" },
  settingsRescan: { zh: "重新扫描", en: "Rescan" },
  settingsSave: { zh: "保存", en: "Save" },
  settingsEngineEnable: { zh: "启用", en: "Enable" },
  browserHandoffTitle: { zh: "需要你操作浏览器", en: "Browser handoff" },
  browserLabel: { zh: "使用浏览器", en: "Browser" },
  browserWindowLabel: { zh: "在主机上显示窗口", en: "Show browser on host" },
  browserHandoffInstruction: { zh: "请在 VicBot 主机打开的浏览器窗口完成当前步骤，再回到这里继续。", en: "Complete this step in the browser window on the VicBot host, then return here to continue." },
  browserHandoffResume: { zh: "完成后继续", en: "I’ve completed it" },
  browserHandoffRetry: { zh: "暂时无法继续浏览器任务，请稍后重试。", en: "The browser task could not resume. Please try again." },
  browserHandoffClosed: { zh: "交接已结束。", en: "This handoff is closed." },
  browserHandoffResumed: { zh: "已确认继续。", en: "Continuation confirmed." },
  settingsEngineDisable: { zh: "停用", en: "Disable" },
  settingsEngineReady: { zh: "可用", en: "Available" },
  settingsEnginePaused: { zh: "暂时暂停", en: "Temporarily paused" },
  settingsEngineDisabled: { zh: "已停用", en: "Disabled" },
  settingsEngineUnavailable: { zh: "暂不可用", en: "Unavailable" },
  settingsEngineUnavailableOption: { zh: "{id}（暂不可用）", en: "{id} (unavailable)" },
  settingsEngineWeb: { zh: "支持联网搜索", en: "Web search" },
  settingsRolesTitle: { zh: "角色默认引擎", en: "Default engine by role" },
  settingsRoleWorker: { zh: "执行", en: "Worker" },
  settingsRoleChair: { zh: "计划 / 讨论", en: "Chair / discussion" },
  settingsRoleVerify: { zh: "独立复核", en: "Independent review" },
  settingsRoleNone: { zh: "没有可用引擎", en: "No available engine" },
  settingsRoleWhy: { zh: "不可用：{why}", en: "Unavailable: {why}" },
  settingsRolePreference: { zh: "角色引擎", en: "Role engine" },
  settingsRoleAuto: { zh: "自动选择", en: "Automatic" },
  settingsRolePreferenceHelp: {
    zh: "由你为执行、计划 / 讨论、独立复核和自动调优分别选择默认引擎。下方的任务类型与处理深度“首选引擎”可进一步覆盖执行角色；显式 @引擎、可用性和联网能力仍然优先。",
    en: "Choose the default engine for worker, chair / discussion, independent review and tuning. The route/effort preference below can further override the worker; explicit @engine designations, availability and required web capability still take precedence.",
  },
  settingsRoleTune: { zh: "自动调优", en: "Automatic tuning" },
  settingsEngineInstallHelp: {
    zh: "在主机上用 vic harness add 安装插件，再重新扫描。首选引擎不可用时，VicBot 会按任务需求选择可用引擎。",
    en: "Install plugins on the host with vic harness add, then rescan. VicBot chooses an available engine for the task when the preference cannot be used.",
  },
  settingsLoading: { zh: "正在加载…", en: "Loading…" },
  settingsApplied: { zh: "设置已应用。", en: "Settings applied." },
  settingsReadOnly: { zh: "当前设备可查看。修改需使用拥有完整权限的设备。", en: "This device can view settings. Changes require a device with full access." },
  settingsUnsupported: { zh: "当前主机版本暂不支持此设置。", en: "This setting requires a newer host." },
  settingsNeedsAccess: { zh: "请配对设备或检查设备权限。", en: "Pair this device or check its permissions." },
  settingsRequestFailed: { zh: "请求未完成。", en: "The request did not complete." },
  settingsMemorySearch: { zh: "搜索长期记忆", en: "Search long-term memory" },
  settingsMemoryIndex: { zh: "{notes} 条长期记忆 · {chunks} 个索引片段", en: "{notes} long-term notes · {chunks} indexed excerpts" },
  settingsMemoryFallback: { zh: "全文索引暂不可用，当前直接搜索记忆文件。", en: "The full-text index is unavailable. Search is reading the note files." },
  settingsMemoryEmpty: { zh: "未找到匹配的长期记忆。", en: "No matching long-term notes." },
  settingsMemoryConflicts: { zh: "发现 {n} 个旧笔记键冲突，未自动合并；请检查记忆文件和历史版本。", en: "{n} legacy note key conflict(s) were reported, not merged; inspect the memory files and history." },
  settingsMemoryTerms: { zh: "匹配词：{terms}", en: "Matching terms: {terms}" },
  settingsMemoryExact: { zh: "标题或键精确匹配", en: "Exact title or key match" },
  settingsMemorySource: { zh: "来源任务 #{id}", en: "Source task #{id}" },
  settingsMemoryBrowse: { zh: "直接浏览全部记忆", en: "Browse all memory" },
  settingsMemoryLong: { zh: "长期记忆", en: "Long-term memory" },
  settingsMemoryShort: { zh: "短期记忆", en: "Short-term memory" },
  settingsMemoryShortHelp: {
    zh: "短期记忆按对话保存事实、进度和排队消息，只用于该对话的后续轮次；完成后归档，不进入长期全文索引。长期索引片段只是同一条记忆的可检索切片，不是额外的记忆。",
    en: "Short-term memory holds each conversation's facts, progress and queued-message notes for later turns. It is archived when finished and is not part of the long-term full-text index. Long-term index excerpts are searchable slices of the same note, not extra memories.",
  },
  settingsMemoryEmptyLong: { zh: "还没有长期记忆。", en: "No long-term memories yet." },
  settingsMemoryEmptyShort: { zh: "还没有短期记忆。", en: "No short-term memory yet." },
  settingsMemoryEmptyFacts: { zh: "这条对话没有记录事实。", en: "This conversation has no recorded facts." },
  settingsMemoryFacts: { zh: "事实", en: "Facts" },
  settingsMemoryProgress: { zh: "进度", en: "Progress" },
  settingsMemoryTold: { zh: "排队消息", en: "Queued messages" },
  settingsMemoryArchived: { zh: "短期记忆随对话更新，结束后仍会保留；归档后仍可浏览，并在续接旧会话时用于恢复进度和已定事项。", en: "Short memory follows the conversation and remains after it finishes; archived entries stay browsable and help restore progress and decisions when continuing an old conversation." },
  settingsMemoryOpenConversation: { zh: "打开来源对话", en: "Open source conversation" },
  settingsMemoryOpenLibrary: { zh: "打开知识库原文", en: "Open the source in Library" },
  settingsMemoryFiltered: { zh: "显示 {shown} / {total} 条", en: "Showing {shown} / {total}" },
  settingsMemoryHidden: { zh: "{n} 条已加载记忆被当前类型或筛选隐藏", en: "{n} loaded memories hidden by the type or filter" },
  settingsMemoryTruncated: { zh: "仅加载最近 {n} 条长期记忆，可在搜索中查询更早条目", en: "Only the latest {n} long-term notes loaded; search can find older entries" },
  settingsMemoryNoFilter: { zh: "没有符合筛选条件的记忆。", en: "No memories match this filter." },
  settingsMemoryGeneral: { zh: "通用范围", en: "General area" },
  settingsMemoryResearch: { zh: "科研范围", en: "Research area" },
  settingsMemoryLife: { zh: "生活范围", en: "Life area" },
  settingsMemoryProject: { zh: "当前项目可见", en: "Current project" },
  settingsMemoryGlobal: { zh: "所有项目可见", en: "All projects" },
  settingsMemoryRecall: { zh: "用于后续召回", en: "Use for future recall" },
  settingsMemoryCorrect: { zh: "更正这条记忆", en: "Correct this memory" },
  settingsMemoryRevisions: { zh: "修订记录", en: "Revision history" },
  settingsMemoryNoRevisions: { zh: "还没有修订记录。", en: "No revisions yet." },
  settingsMemoryState: { zh: "会话状态摘要", en: "Conversation state" },
  settingsMemoryObjective: { zh: "目标", en: "Objective" },
  settingsMemoryFocus: { zh: "当前焦点", en: "Current focus" },
  settingsMemoryPending: { zh: "待续步骤", en: "Pending steps" },
  settingsMemoryDeliverable: { zh: "最近交付物", en: "Latest deliverable" },
  clear: { zh: "清除", en: "Clear" },
  memoryType: { zh: "记忆类型", en: "Memory type" },
  filterMemories: { zh: "筛选已加载的记忆", en: "Filter loaded memories" },
  all: { zh: "全部", en: "All" },
  expand: { zh: "展开", en: "Expand" },
  collapse: { zh: "收起", en: "Collapse" },
  progressSending: { zh: "正在发送…", en: "Sending…" },
  progressAccepted: { zh: "已收到，正在处理", en: "Message accepted" },
  progressQueued: { zh: "排队中", en: "Queued" },
  progressWorking: { zh: "处理中", en: "Working" },
  progressReviewing: { zh: "正在复核结果", en: "Checking the result" },
  progressWaiting: { zh: "等待你的回复", en: "Waiting for you" },
  progressApproval: { zh: "等待你确认", en: "Waiting for your approval" },
  progressPartsWaiting: { zh: "等待子任务", en: "Waiting on sub-tasks" },
  progressScheduled: { zh: "已安排后续执行", en: "Scheduled" },
  progressRouting: { zh: "等待分配任务", en: "Waiting for a route" },
  progressParts: { zh: "正在处理 {n} 个子任务", en: "Working on {n} sub-task(s)" },
  progressEarlier: { zh: "查看此前 {n} 个步骤", en: "View {n} earlier step(s)" },
  progressStarting: { zh: "正在启动…", en: "Starting up…" },
  progressQuiet: { zh: "{dur} 内暂无新步骤，任务仍在运行", en: "Still running · no new steps for {dur}" },
  progressActions: { zh: "{n} 次工具调用", en: "{n} tool call(s)" },
  progressThinkingLog: { zh: "模型诊断摘要", en: "Model diagnostic summary" },
  copy: { zh: "复制", en: "Copy" },
  workOrder: { zh: "任务说明", en: "Work order" },
  pairOfferHint: { zh: "用手机扫描二维码，或复制下方配对链接。二维码只在本机生成，配对码五分钟后失效。", en: "Scan the QR with your phone, or copy the pairing link. The QR is generated on this host and the code expires in five minutes." },
  pairCopyLink: { zh: "复制配对链接", en: "Copy pairing link" },
  pairNoLink: { zh: "没有可用的手机地址。", en: "No phone-reachable address." },
  handoff: { zh: "交接单", en: "Handoff" },
  handoffTitle: { zh: "任务交接单", en: "Task handoff" },
  handoffHint: { zh: "由任务账本生成，不调用模型，不改变任务。", en: "Built from the task ledger. It does not call a model and does not change the task." },
  handoffDownload: { zh: "下载 .md", en: "Download .md" },
  handoffFailed: { zh: "无法生成交接单：{why}", en: "Could not build the handoff: {why}" },
  copied: { zh: "已复制", en: "Copied" },
  quote: { zh: "引用", en: "Quote" },
  showFull: { zh: "展开全文", en: "Show full answer" },
  showSummary: { zh: "收起到摘要", en: "Back to the summary" },
  showLess: { zh: "收起", en: "Collapse" },
  previewTag: { zh: "预览", en: "Preview" },
  previewNote: { zh: "以下只是原文开头，全文共 {n} 字", en: "the opening only; the message is {n} characters" },
  sourcesLabel: { zh: "来源", en: "Sources" },
  stepsAll: { zh: "共 {n} 步", en: "{n} steps" },
  stepsHide: { zh: "收起步骤", en: "Hide steps" },
  filePanelOrder: { zh: "第 {n} 份文件", en: "File {n}" },
  filePanelPages: { zh: "{n} 页", en: "{n} pages" },
  filePanelExtracted: { zh: "以下是从 PDF 提取的文字，不是原版排版；需要核对时请下载原件。", en: "Text extracted from the PDF, not the original layout. Download the file to check it." },
  filePanelOpenPage: { zh: "按页查看", en: "Read a page" },
  filePanelGo: { zh: "查看该页", en: "Show page" },
  filePanelPrev: { zh: "上一页", en: "Previous" },
  filePanelNext: { zh: "下一页", en: "Next" },
  filePanelPageWord: { zh: "页", en: "Page" },
  filePanelDownload: { zh: "下载原件", en: "Download original" },
  filePanelBack: { zh: "回到会话", en: "Back to conversation" },
  filePanelGone: { zh: "这个文件已被删除或不可用；不会用别的文件顶替。", en: "This file was removed or is unavailable. No other file is shown in its place." },
  filePanelNotPdf: { zh: "这不是 PDF，没有页码可取；只能下载原件。", en: "Not a PDF, so there are no pages to show. The original can still be downloaded." },
  filePanelNoText: { zh: "这一页没有可提取的文字（可能是空白页或扫描页）。", en: "No extractable text on this page (blank or scanned page)." },
  filePanelSameFile: { zh: "会话里有两份以上文件时，在这一栏按编号选，或在问题里写“第 N 份文件第 M 页”。", en: "With more than one file, pick by number here, or write “file N page M” in the question." },
  attachMenu: { zh: "添加附件", en: "Attach a file" },
  attachPdf: { zh: "PDF", en: "PDF" },
  attachPdfHint: { zh: "论文、报告、扫描页", en: "A paper, a report, a scanned page" },
  attachText: { zh: "Markdown / 文本", en: "Markdown / text" },
  attachTextHint: { zh: "笔记、草稿、访谈记录", en: "Notes, drafts, a transcript" },
  attachData: { zh: "CSV / JSON", en: "CSV / JSON" },
  attachDataHint: { zh: "表格、数据集、配置", en: "A table, a dataset, a config" },
  showOlder: { zh: "加载更早的消息（还有 {n} 条）", en: "Show older messages ({n} more)" },
  today: { zh: "今天", en: "Today" },
  yesterday: { zh: "昨天", en: "Yesterday" },
  last7Days: { zh: "近 7 天", en: "Last 7 days" },
  earlier: { zh: "更早", en: "Earlier" },
  nothingRunning: { zh: "当前没有进行中的任务。", en: "Nothing running." },
  noConvs: { zh: "还没有对话记录。", en: "No conversations yet." },
  homeTarget: { zh: "首页 · VicBot 自动归类与分配", en: "Home · VicBot decides where this goes" },
  editionDaily: { zh: "日常版", en: "Daily" },
  editionWork: { zh: "工作版", en: "Work" },
  sharedMemory: { zh: "共享记忆", en: "Shared memory" },
  workProjectsTitle: { zh: "工作文件夹", en: "Project folders" },
  workNoProjectsShort: { zh: "选择文件夹后创建项目。", en: "Choose a folder to start a project." },
  workAllProjects: { zh: "全部项目", en: "All projects" },
  workCwdPlaceholder: { zh: "指定项目文件夹路径，如 ~/Desktop/Project", en: "Working folder path, e.g. ~/Desktop/Project" },
  workUseDir: { zh: "打开", en: "Open" },
  workSwitchDir: { zh: "切换目录", en: "Switch" },
  workNeedDirTitle: { zh: "请先指定工作文件夹", en: "Choose a working folder first" },
  workNeedDirHint: {
    zh: "工作版按项目目录管理文件与任务，并与日常版共享同一份记忆与知识库。",
    en: "Work organizes files and tasks by project folder while sharing memory and Library with Daily.",
  },
  workNeedDirToast: { zh: "工作版需要先指定一个工作文件夹，才能开始新项目任务。", en: "Specify a working folder first to start a project task in Work edition." },
  workTarget: { zh: "工作版 · {dir}", en: "Work · {dir}" },
  workTargetNone: { zh: "工作版 · 未指定工作文件夹", en: "Work · No working folder selected" },
  workNewTask: { zh: "新项目任务", en: "New project task" },
  workNewTaskPlus: { zh: "＋ 新项目任务", en: "＋ New project task" },
  workWelcomeTitle: { zh: "工作版 · 项目空间", en: "Work · Project workspace" },
  workWelcomeSub: {
    zh: "选定工作文件夹后，代码、数据、脚本与文档都会留在该目录中；你的个人偏好、长期记忆和知识库与日常版完全共享。",
    en: "Choose a working folder so code, data, scripts and docs stay organized inside your project. Your profile, long-term memory and Library stay shared with Daily.",
  },
  workPlaceholder: { zh: "描述项目任务…", en: "Describe a task…" },
  workNoProjects: { zh: "还没有项目文件夹，先在上方输入一个路径。", en: "No project folders yet. Enter a folder path above." },
  workNoConvs: { zh: "这个项目文件夹里还没有对话任务。", en: "No project conversations in this folder yet." },
  checkUpdate: { zh: "检查更新", en: "Check update" },
  updateChecking: { zh: "正在检查更新…", en: "Checking for updates…" },
  updateUpToDate: { zh: "已是最新版本。", en: "Already up to date." },
  updateAvailableRelease: { zh: "发现新版本 {latest}（当前 {current}）", en: "New version {latest} available (current {current})" },
  updateAvailableGit: { zh: "发现 {n} 个新更新（{current} → {latest}）", en: "{n} update(s) available ({current} → {latest})" },
  updateApplyBtn: { zh: "立即更新并重启", en: "Update & restart" },
  updateApplying: { zh: "正在更新…", en: "Updating…" },
  // Installing a published release: the same act on two kinds of host, so two labels.
  updateInstall: { zh: "安装并重启", en: "Install and restart" },
  updateInstallInstaller: { zh: "下载并打开安装程序", en: "Download & open installer" },
  updateInstallNeedsFull: { zh: "安装需要完整权限的设备。", en: "Installing needs a full-scope device." },
  updateInstallNeedsNewer: { zh: "这个后台版本较早，只能下载安装包手动升级。", en: "This daemon predates packaged installs; download the installer instead." },
  updateInstallNoAsset: { zh: "这个平台没有可自动安装的包，请用下载链接。", en: "Nothing published matches this host; use the download link." },
  updateInstallChecking: { zh: "正在确认版本…", en: "Checking the release…" },
  updateInstallDownloadPct: { zh: "正在下载 {pct}% · {mb} / {total} MB", en: "Downloading {pct}% · {mb} / {total} MB" },
  updateInstallDownloadBytes: { zh: "正在下载 {mb} MB", en: "Downloading {mb} MB" },
  updateInstallVerifying: { zh: "正在校验发布方给的 SHA-256…", en: "Verifying the published SHA-256…" },
  updateInstallNoChecksum: { zh: "这个版本没有发布校验和，安装时无法校验（已按你的选择继续）。", en: "This release publishes no checksum, so the download cannot be verified (continuing because you asked)." },
  updateInstallSelfTest: { zh: "正在确认下载的程序能跑起来…", en: "Checking that the download runs…" },
  updateInstallSwapping: { zh: "正在替换当前程序…", en: "Replacing the current program…" },
  updateInstallOpening: { zh: "正在打开安装程序…", en: "Opening the installer…" },
  updateInstallStaged: { zh: "{asset} 已打开，接下来交给系统安装程序。", en: "{asset} is open; the system installer takes over from here." },
  updateInstallRestarting: { zh: "已安装 {version}，正在重启…", en: "Installed {version}; restarting…" },
  updateInstallDone: { zh: "已安装 {version}，重启 VicBot 后生效。", en: "Installed {version}; restart VicBot to run it." },
  updateInstallCancelled: { zh: "已取消，什么都没改变。", en: "Cancelled; nothing changed." },
  updateInstallFailed: { zh: "安装没有完成：{problem}", en: "The install did not finish: {problem}" },
  updateInstallCancel: { zh: "取消", en: "Cancel" },
  updateDownloadBtn: { zh: "下载新版本", en: "Download release" },
  updateLaterBtn: { zh: "稍后", en: "Later" },
  homePlaceholder: { zh: "问问 VicBot…", en: "Ask VicBot…" },
  freshPlaceholder: { zh: "开始新对话…", en: "Start a new chat…" },
  followUpPlaceholder: { zh: "继续追问…", en: "Follow up…" },
  workingPlaceholder: { zh: "追加要求…", en: "Add instructions…" },
  welcomeTitle: { zh: "今天想研究什么？", en: "What are you working on?" },
  welcomeSubSimple: {
    zh: "追问会自动留在当前对话，新话题会另起对话。日常交流即问即答，需要深入调研、写代码或联网检索时我会在后台持续推进。",
    en: "Follow-ups stay in their conversation; a new topic gets its own. Everyday questions get fast replies, while deep research, coding and web lookups run cleanly in the background.",
  },
  welcomeSubDev: {
    zh: "追问自动归属原对话，新话题由前台 triage 路由到 explore / build / operate（pi、codex、omp）。运行中仍可随时插话。",
    en: "Follow-ups stay in their conversation; a new topic gets its own. Triage routes work across pi, codex and omp — and you can keep talking while it runs.",
  },
  startExplore: { zh: "深度调研一个问题", en: "Explore a question" },
  startExplorePrompt: { zh: "帮我调研这个问题并给出带来源的精简结论：", en: "Explore this question and give me a short, cited answer: " },
  startBuild: { zh: "写代码 / 修 Bug", en: "Plan a build" },
  startBuildPrompt: { zh: "帮我设计并实现：", en: "Plan and build " },
  startStatus: { zh: "查看当前状态", en: "Check status" },
  attach: { zh: "附件", en: "Attach" },
  voice: { zh: "语音", en: "Voice" },
  auto: { zh: "自动", en: "Auto" },
  routeExplore: { zh: "研究", en: "Explore" },
  routeBuild: { zh: "编程", en: "Build" },
  routeOperate: { zh: "执行", en: "Operate" },
  effortQuick: { zh: "快速", en: "Quick" },
  effortStd: { zh: "标准", en: "Std" },
  effortDeep: { zh: "深度", en: "Deep" },
  discussion: { zh: "对话记录", en: "Discussion" },
  board: { zh: "任务看板", en: "Board" },
  rawLog: { zh: "原始日志", en: "Raw log" },
  hideRawLog: { zh: "隐藏日志", en: "Hide raw log" },
  messageTask: { zh: "给此任务发消息", en: "Message this task" },
  grantTrust: { zh: "提升权限", en: "Grant more trust" },
  stop: { zh: "停止", en: "Stop" },
  cancelTask: { zh: "取消任务", en: "Cancel task" },
  terminateTask: { zh: "强制终止", en: "Terminate" },
  terminateHint: {
    zh: "强制终止会杀死当前运行，并清除待处理事件、排队消息、定时器和卡片，任务不会再次自行重启。记录会保留。",
    en: "A hard stop kills the current run and clears pending events, queued messages, timers and cards, so the task cannot restart itself. The record is kept.",
  },
  terminateConfirm: { zh: "强制终止 #{id}？\n\n{why}", en: "Terminate #{id}?\n\n{why}" },
  terminated: { zh: "已强制终止", en: "Terminated" },
  close: { zh: "关闭", en: "Close" },
  reset: { zh: "重置", en: "Reset" },
  theme: { zh: "主题", en: "Theme" },
  themeAuto: { zh: "跟随系统", en: "Auto" },
  themeLight: { zh: "浅色", en: "Light" },
  themeDark: { zh: "深色", en: "Dark" },
  language: { zh: "语言", en: "Language" },
  uiMode: { zh: "界面模式", en: "Interface mode" },
  uiModeSimple: { zh: "简洁模式", en: "Simple" },
  uiModeDev: { zh: "开发者模式", en: "Developer" },
  uiModeHint: {
    zh: "简洁模式隐藏底层引擎名、路径与 Token 计数；开发者模式显示完整调试与原始日志。",
    en: "Simple mode hides internal harness names, paths and token counters; Developer mode shows full telemetry and Raw log.",
  },
  conclusion: { zh: "核心结论", en: "Conclusion" },
  partsCount: { zh: "完整回答共 {n} 个部分", en: "{n} parts in the full answer" },
  partSingle: { zh: "完整回答共 1 个部分", en: "1 part in the full answer" },
  moreParts: { zh: "还有 {n} 个部分，点击展开全文查看", en: "+{n} more in the full answer" },
  finishedIn: { zh: "耗时 {dur}", en: "Finished in {dur}" },
  stoppedIn: { zh: "已停止 · {dur}", en: "Stopped in {dur}" },
  blockedIn: { zh: "已暂停 · {dur}", en: "Blocked in {dur}" },
  pauseDailyCap: { zh: "等待每日额度的下一个本地日", en: "Waiting for the daily spending guard" },
  pauseReview: { zh: "等待独立复核引擎", en: "Waiting for an independent reviewer" },
  pauseHarness: { zh: "等待可用的执行引擎", en: "Waiting for an available engine" },
  pauseBudget: { zh: "任务预算已用完", en: "Task budget exhausted" },
  pauseQuota: { zh: "等待额度恢复", en: "Waiting for quota" },
  pauseUsage: { zh: "等待用量限制解除", en: "Waiting for a usage limit to clear" },
  pauseAuth: { zh: "需要重新授权", en: "Needs authorization" },
  pauseApproval: { zh: "等待确认", en: "Waiting for approval" },
  pauseBrowser: { zh: "等待浏览器操作完成", en: "Waiting for the browser" },
  pauseNext: { zh: "下次检查：{time}", en: "Next check: {time}" },
  pauseResumeStage: { zh: "恢复阶段：{stage}", en: "Resume at: {stage}" },
  pauseStageRoute: { zh: "选路", en: "routing" },
  pauseStageWork: { zh: "执行", en: "work" },
  pauseStageSynthesize: { zh: "汇总", en: "synthesis" },
  pauseStageVerify: { zh: "复核", en: "verification" },
  pauseStageDiscussion: { zh: "讨论", en: "discussion" },
  failedIn: { zh: "未完成 · {dur}", en: "Failed in {dur}" },
  // Host connection dialog
  hostTitle: { zh: "连接 VicBot 主机", en: "Connect to VicBot Host" },
  hostDesc: {
    zh: "输入电脑上运行 VicBot 的局域网或 Tailscale 地址（例如 http://192.168.1.10:7420），再填入电脑端运行 vic pair 生成的配对码。",
    en: "Enter the LAN or Tailscale URL where your VicBot host is running (for example http://192.168.1.10:7420), plus a pairing code from running `vic pair` on that host.",
  },
  hostUrlLabel: { zh: "主机地址", en: "Host URL" },
  hostUrlPlaceholder: { zh: "例如 http://192.168.1.10:7420 或 https://my-mac.ts.net", en: "e.g. http://192.168.1.10:7420 or https://my-mac.ts.net" },
  hostCodePlaceholder: { zh: "8 位配对码（如已配对可留空）", en: "8-char pairing code (leave blank if already paired)" },
  hostDevicePlaceholder: { zh: "设备名称（例如 我的手机）", en: "Device name (e.g. My Phone)" },
  hostConnectBtn: { zh: "测试并连接", en: "Test & Connect" },
  hostClearBtn: { zh: "恢复默认本地主机", en: "Use current origin" },
  hostStatusTesting: { zh: "正在测试连接…", en: "Testing connection…" },
  hostStatusOk: { zh: "已成功连接主机！", en: "Connected to host!" },
  hostStatusNeedPair: { zh: "主机在线，请输入配对码完成配对。", en: "Host is reachable — enter a pairing code to connect." },
  hostStatusErr: { zh: "无法连接到该地址，请确认主机已运行 vic serve 且网络互通。", en: "Could not reach that host. Check that `vic serve` is running and reachable." },
};

const ROUTE_SIMPLE: Record<string, { zh: string; en: string }> = {
  explore: { zh: "分析研究", en: "Research" },
  build: { zh: "编写代码", en: "Code" },
  operate: { zh: "本地执行", en: "Action" },
};

const STATUS_SIMPLE: Record<string, { zh: string; en: string }> = {
  needs_route: { zh: "待分配", en: "Routing" },
  queued: { zh: "排队中", en: "Queued" },
  working: { zh: "处理中", en: "Working" },
  verifying: { zh: "核验中", en: "Checking" },
  waiting_input: { zh: "待确认", en: "Waiting" },
  waiting_approval: { zh: "待批准", en: "Approval" },
  waiting_child: { zh: "协作中", en: "In progress" },
  waiting_timer: { zh: "定时等待", en: "Scheduled" },
  done: { zh: "已完成", en: "Done" },
  blocked: { zh: "已暂停", en: "Paused" },
  failed: { zh: "未完成", en: "Failed" },
  cancelled: { zh: "已取消", en: "Cancelled" },
};

export function t(key: string, vars?: Record<string, string | number>): string {
  const entry = DICT[key];
  let out = entry ? entry[currentLang] : key;
  if (vars) {
    for (const [k, v] of Object.entries(vars)) {
      out = out.replaceAll(`{${k}}`, String(v));
    }
  }
  return out;
}

export function routeLabel(route: string): string {
  if (devMode) return route;
  return ROUTE_SIMPLE[route]?.[currentLang] ?? route;
}

export function statusLabel(status: string): string {
  if (devMode && currentLang === "en") return status.replace(/_/g, " ");
  return STATUS_SIMPLE[status]?.[currentLang] ?? status.replace(/_/g, " ");
}

/** Groups a timestamp into Today / Yesterday / Last 7 days / Earlier. */
export function timeBucketKey(ts: number, now = Date.now()): "today" | "yesterday" | "last7Days" | "earlier" {
  const startOfToday = new Date(now);
  startOfToday.setHours(0, 0, 0, 0);
  const todayMs = startOfToday.getTime();
  const yesterdayMs = todayMs - 86_400_000;
  const weekMs = todayMs - 6 * 86_400_000;
  if (ts >= todayMs) return "today";
  if (ts >= yesterdayMs) return "yesterday";
  if (ts >= weekMs) return "last7Days";
  return "earlier";
}

/** Updates static HTML elements in `ui/index.html` to reflect current language and mode. */
export function applyStaticI18n(): void {
  applyRootAttrs();
  const set = (selector: string, text: string) => {
    const el = document.querySelector(selector);
    if (el) el.textContent = text;
  };
  set('#filters button[data-filter="all"]', t("filterAll"));
  set('#filters button[data-filter="active"]', t("filterActive"));
  set('#filters button[data-filter="done"]', t("filterDone"));
  set('#edition-seg button[data-edition="daily"]', t("editionDaily"));
  set('#edition-seg button[data-edition="work"]', t("editionWork"));
  set('#tabbar [data-tab="home"] span', t("home"));
  set('#tabbar [data-tab="chats"] span', t("chats"));
  set('#tabbar [data-tab="decisions"] span', t("decisions"));
  set('#tabbar [data-tab="settings"] span', t("settings"));
  const tabs = {
    home: t("home"),
    chats: t("chats"),
    new: t("newConv"),
    decisions: t("decisions"),
    settings: t("settings"),
  } as const;
  for (const [tab, label] of Object.entries(tabs)) {
    document.querySelector(`#tabbar [data-tab="${tab}"]`)?.setAttribute("aria-label", label);
  }
  set("#interrupt-label", t("interruptRedirect"));
  set("#thread-index-btn span", t("index"));
  set("#brand-home .name", "VicBot");
  document.getElementById("brand-home")?.setAttribute("title", "VicBot Home");
  set("#work-projects-title", t("workProjectsTitle"));
  set("#work-shared-mem", t("sharedMemory"));
  set("#work-bar-shared", t("sharedMemory"));
  set("#work-bar-go", t("workUseDir"));
  const workBarInput = document.getElementById("work-bar-input") as HTMLInputElement | null;
  if (workBarInput) workBarInput.placeholder = t("workCwdPlaceholder");
  set("#watches-btn span", t("watches"));
  set("#alarm-intro", t("alarmIntro"));
  set("#alarm-title-label", t("alarmTitleLabel"));
  set("#alarm-goal-label", t("alarmGoalLabel"));
  document.getElementById("alarm-title")?.setAttribute("placeholder", t("alarmTitlePlaceholder"));
  document.getElementById("alarm-goal")?.setAttribute("placeholder", t("alarmGoalPlaceholder"));
  set("#alarm-cadence-label", t("alarmCadenceLabel"));
  set("#alarm-weekday-label", t("alarmWeekdayLabel"));
  set("#alarm-time-label", t("alarmTimeLabel"));
  set("#alarm-date-label", t("alarmDateLabel"));
  set("#alarm-route-label", t("alarmRouteLabel"));
  set("#alarm-effort-label", t("alarmEffortLabel"));
  set("#alarm-add", t("alarmCreate"));
  set("#libimport-plugin-title", t("libPluginTitle"));
  set("#libimport-plugin-desc", t("libPluginDesc"));
  set("#library-bulk-label", t("libBulkLabel"));
  set("#library-bulk-desc", t("libBulkDesc"));
  set("#library-bulk-note", t("libBulkNote"));
  set("#mail-plugin-title", t("mailPluginTitle"));
  set("#mail-plugin-desc", t("mailPluginDesc"));
  set("#alarms-plugin-title", t("alarmPluginTitle"));
  set("#alarms-plugin-desc", t("alarmPluginDesc"));
  document.querySelector('#alarm-cadence option[value="once"]')!.textContent = t("alarmOnce");
  document.querySelector('#alarm-cadence option[value="daily"]')!.textContent = t("alarmDaily");
  document.querySelector('#alarm-cadence option[value="weekly"]')!.textContent = t("alarmWeekly");
  set("#library-btn span", t("library"));
  set('#settings-nav [data-settings="library"]', t("library"));
  set('#settings-nav [data-settings="wechat"]', t("wechatPlugin"));
  set('#settings-nav [data-settings="mail"]', t("mail"));
  set("#library-title-label", t("library"));
  set("#library-import-btn", t("importMaterial"));
  set("#library-edit-title", t("libraryEditTitle"));
  set("#library-export-bib", t("libraryExportBib"));
  set("#library-export-ris", t("libraryExportRis"));
  set("#library-bulk-run", t("libraryImportFile"));
  set("#library-cancel-edit", t("cancelShort"));
  for (const [field, key] of [
    ["library-title", "libraryTitlePlaceholder"],
    ["library-note", "libraryNotePlaceholder"],
    ["library-tags-input", "libraryTagsPlaceholder"],
    ["library-authors", "libraryAuthorsPlaceholder"],
    ["library-year", "libraryYearPlaceholder"],
    ["library-venue", "libraryVenuePlaceholder"],
  ] as const) {
    document.getElementById(field)?.setAttribute("placeholder", t(key));
  }
  set("#paper-title", t("importMaterial"));
  document.getElementById("paper-text")?.setAttribute("placeholder", t("importPlaceholder"));
  document.getElementById("paper-effort")?.setAttribute("aria-label", t("settingsEffort"));
  set("#paper-effort option[value=quick]", t("effortQuick"));
  set("#paper-effort option[value=standard]", t("effortStd"));
  set("#paper-effort option[value=deep]", t("effortDeep"));
  set("#paper-read-label", t("importReadArticle"));
  set("#paper-brief", t("importSaveBrief"));
  set("#paper-save-only", t("importSaveOnly"));
  set("#paper-close", t("close"));
  set("#files-btn span", t("files"));
  set("#decisions-title", t("decisions"));
  set("#decision-add-label", t("decisionAdd"));
  set("#decision-add", t("decisionAddToQueue"));
  const decisionsClose = document.getElementById("decisions-close");
  decisionsClose?.setAttribute("title", t("close"));
  decisionsClose?.setAttribute("aria-label", t("close"));
  for (const [id, key] of [["decision-title", "decisionTitle"], ["decision-detail", "decisionContext"], ["decision-options", "decisionOptions"]] as const) {
    const field = document.getElementById(id);
    field?.setAttribute("placeholder", t(key));
    field?.setAttribute("aria-label", t(key));
  }
  set('#settings-nav [data-settings="market"]', t("market"));
  set("#market-plugins-tab", t("marketPlugins"));
  set("#market-packs-tab", t("marketPacks"));
  set("#market-packs-note", t("marketPacksNote"));
  set("#market-search", t("search"));
  set("#market-sub-back", t("marketBack"));
  document.getElementById("market-q")?.setAttribute("placeholder", t("marketSearchPlaceholder"));
  set("#telegram-plugin-title", t("telegramPluginTitle"));
  set("#feishu-plugin-title", t("feishuPluginTitle"));
  set("#x-plugin-title", t("xPluginTitle"));
  set("#mail-scan-title", t("mailScanTitle"));
  set("#library-tab-sources", t("kgTabSources"));
  set("#library-tab-concepts", t("kgTabConcepts"));
  set("#kg-back", t("kgBack"));
  document.getElementById("kg-q")?.setAttribute("placeholder", t("kgSearch"));
  set("#kg-sort option[value=recent]", t("kgSortRecent"));
  set("#kg-sort option[value=count]", t("kgSortCount"));
  set("#kg-sort option[value=label]", t("kgSortLabel"));
  set("#kg-rebuild", t("kgRebuild"));
  set("#mail-scan-hint", t("mailScanHint"));
  set("#wechat-plugin-title", t("wechatPlugin"));
  set("#wechat-plugin-desc", t("wechatPluginDescription"));
  set("#wecom-kf-title", t("wechatPairTitle"));
  set("#wecom-kf-pair", t("wechatPairGenerate"));
  document.getElementById("wecom-kf-qr")?.setAttribute("alt", t("wechatPairQr"));
  set("#usage-btn span", t("spend"));
  set("#status-btn", t("status"));
  set("#update-check-btn", t("checkUpdate"));
  set("#update-apply-btn", t("updateApplyBtn"));
  set("#update-install-cancel", t("updateInstallCancel"));
  set("#update-download-link", t("updateDownloadBtn"));
  set("#update-later-btn", t("updateLaterBtn"));
  set("#devices-btn", t("devices"));
  set("#devices h3", t("devices"));
  set("#device-current-host-label", t("deviceCurrentHost"));
  set("#devices button[value=close]", t("close"));
  set("#new-code", t("devicePairCode"));
  set("#code-scope option[value=standard]", t("deviceScopeStandard"));
  set("#code-scope option[value=notify]", t("deviceScopeNotify"));
  set("#code-scope option[value=full]", t("deviceScopeFull"));
  set("#device-list-title", t("deviceList"));
  set("#device-pair-title", t("devicePair"));
  set("#device-scope-label", t("deviceAccess"));
  set("#device-address-title", t("deviceAddresses"));
  set("#device-switch-host", t("deviceSwitchHost"));
  set("#direct-account-title", t("deviceDirectAccount"));
  set("#direct-account-user-label", t("deviceUsername"));
  set("#direct-account-password-label", t("devicePassword"));
  set("#direct-account-save", t("deviceSaveAccount"));
  document.getElementById("pair-qr")?.setAttribute("alt", t("devicePairQr"));
  set("#install-btn", t("installApp"));
  set("#fb-side", t("feedback"));
  set("#settings-title", t("settings"));
  set("#pair-offer-hint", t("pairOfferHint"));
  set("#pair-copy-link", t("pairCopyLink"));
  set("#handoff-title", t("handoffTitle"));
  set("#handoff-hint", t("handoffHint"));
  set("#handoff-copy", t("copy"));
  set("#handoff-download", t("handoffDownload"));
  set("#handoff-close", t("close"));
  set('#settings-nav [data-settings="general"]', t("settingsGeneral"));
  set('#settings-nav [data-settings="engines"]', t("settingsEngines"));
  set("#engine-roles-title", t("settingsRolesTitle"));
  set('#tabs button[data-tab="workorder"]', t("workOrder"));
  set('#settings-nav [data-settings="memory"]', t("settingsMemory"));
  set("#settings-preferences-title", t("settingsPreferences"));
  set("#settings-tools-title", t("settingsTools"));
  set("#settings-host-title", t("settingsHost"));
  set("#engine-routing-title", t("settingsDefaultEngine"));
  set("#engine-route-label", t("settingsTaskType"));
  set("#engine-effort-label", t("settingsEffort"));
  set("#engine-choice-label", t("settingsEnginePreference"));
  set("#engine-save", t("settingsSave"));
  set("#engine-installed-title", t("settingsInstalledEngines"));
  set("#engine-reload", t("settingsRescan"));
  set("#memory-query-label", t("settingsMemorySearch"));
  set("#memory-submit", t("search"));
  set("#memory-short-help", t("settingsMemoryShortHelp"));
  set("#memory-kind-label", t("memoryType"));
  const memoryKind = document.getElementById("memory-kind") as HTMLSelectElement | null;
  if (memoryKind) {
    memoryKind.options[0]!.textContent = t("all");
    memoryKind.options[1]!.textContent = t("settingsMemoryLong");
    memoryKind.options[2]!.textContent = t("settingsMemoryShort");
  }
  const memoryFilter = document.getElementById("memory-filter") as HTMLInputElement | null;
  if (memoryFilter) memoryFilter.placeholder = t("filterMemories");
  set("#memory-clear-filter", t("clear"));
  set("#memory-long-title", t("settingsMemoryLong"));
  set("#memory-short-title", t("settingsMemoryShort"));
  set("#engine-preference-help", t("settingsEnginePreferenceHelp"));
  set("#browser-label", t("browserLabel"));
  set("#browser-window-label", t("browserWindowLabel"));
  set("#appearance-btn", t("appearance"));
  const settingsButton = document.getElementById("settings-btn");
  settingsButton?.setAttribute("aria-label", t("settings"));
  settingsButton?.setAttribute("title", t("settings"));
  document.getElementById("settings-nav")?.setAttribute("aria-label", t("settings"));
  document.getElementById("settings-close")?.setAttribute("aria-label", t("close"));
  set("#head-details", t("details"));
  set("#search-btn span", t("search"));
  set("#decisions-btn", t("decisions"));
  set("#profile-btn", t("aboutYou"));
  set("#target-clear span", t("newConv"));
  set("#attach-btn span", t("attach"));
  const attachMenu = document.getElementById("attach-menu");
  attachMenu?.setAttribute("aria-label", t("attachMenu"));
  set("#am-pdf", t("attachPdf"));
  set("#am-pdf-hint", t("attachPdfHint"));
  set("#am-text", t("attachText"));
  set("#am-text-hint", t("attachTextHint"));
  set("#am-data", t("attachData"));
  set("#am-data-hint", t("attachDataHint"));
  set("#voice-label", t("voice"));
  set('#route-seg button[data-route=""]', t("auto"));
  set('#route-seg button[data-route="explore"]', t("routeExplore"));
  set('#route-seg button[data-route="build"]', t("routeBuild"));
  set('#route-seg button[data-route="operate"]', t("routeOperate"));
  set('#effort-seg button[data-effort=""]', t("auto"));
  set('#effort-seg button[data-effort="quick"]', t("effortQuick"));
  set('#effort-seg button[data-effort="standard"]', t("effortStd"));
  set('#effort-seg button[data-effort="deep"]', t("effortDeep"));
  set('#tabs button[data-tab="discussion"]', t("discussion"));
  set('#tabs button[data-tab="board"]', t("board"));
  set("#d-message", t("messageTask"));
  set("#d-trust", t("grantTrust"));
  set("#appearance h3", t("appearance"));
  set("#appearance-theme-lbl", t("theme"));
  set('#theme-seg button[data-theme=""]', t("themeAuto"));
  set('#theme-seg button[data-theme="light"]', t("themeLight"));
  set('#theme-seg button[data-theme="dark"]', t("themeDark"));
  set("#appearance-lang-lbl", t("language"));
  set("#appearance-mode-lbl", t("uiMode"));
  set('#mode-seg button[data-mode="simple"]', t("uiModeSimple"));
  set('#mode-seg button[data-mode="dev"]', t("uiModeDev"));
  set("#appearance-mode-hint", t("uiModeHint"));
  set("#appearance-reset", t("reset"));
  set("#appearance-close", t("close"));
  set("#host-dialog-title", t("hostTitle"));
  set("#host-dialog-desc", t("hostDesc"));
  set("#host-connect-go", t("hostConnectBtn"));
  set("#host-connect-clear", t("hostClearBtn"));
  set("#host-connect-close", t("close"));
  const hostUrl = document.getElementById("host-url") as HTMLInputElement | null;
  if (hostUrl) hostUrl.placeholder = t("hostUrlPlaceholder");
  const hostCode = document.getElementById("host-code") as HTMLInputElement | null;
  if (hostCode) hostCode.placeholder = t("hostCodePlaceholder");
  const hostDevice = document.getElementById("host-device") as HTMLInputElement | null;
  if (hostDevice) hostDevice.placeholder = t("hostDevicePlaceholder");
  const searchQ = document.getElementById("search-q") as HTMLInputElement | null;
  if (searchQ) searchQ.placeholder = t("searchPlaceholder");
  const toolsNav = document.getElementById("tools");
  if (toolsNav) toolsNav.setAttribute("aria-label", t("library"));
}
