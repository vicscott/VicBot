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
  library: { zh: "知识库", en: "Library" },
  paperInbox: { zh: "论文收件箱", en: "Paper inbox" },
  importPaperBtn: { zh: "导入链接 / 公众号 / 论文", en: "Import link / WeChat / Paper" },
  files: { zh: "文件", en: "Files" },
  market: { zh: "领域能力", en: "Market" },
  spend: { zh: "用量", en: "Spend" },
  status: { zh: "系统状态", en: "Status" },
  devices: { zh: "设备管理", en: "Devices" },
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
  decisions: { zh: "待决策", en: "Decisions" },
  aboutYou: { zh: "个人偏好", en: "About you" },
  appearance: { zh: "外观和语言", en: "Appearance and language" },
  settings: { zh: "设置", en: "Settings" },
  settingsGeneral: { zh: "常规", en: "General" },
  settingsEngines: { zh: "执行引擎", en: "Execution engines" },
  settingsMemory: { zh: "记忆", en: "Memory" },
  settingsPreferences: { zh: "个人设置", en: "Preferences" },
  settingsTools: { zh: "工作区工具", en: "Workspace tools" },
  settingsHost: { zh: "主机和设备", en: "Host and devices" },
  settingsDefaultEngine: { zh: "默认执行引擎", en: "Default engine" },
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
  showSummary: { zh: "收起摘要", en: "Show summary" },
  showLess: { zh: "收起", en: "Show less" },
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
  workPlaceholder: { zh: "在当前项目文件夹中交代任务…  Enter 发送 · Shift+Enter 换行", en: "Describe work in this project folder…  Enter sends · Shift+Enter for a new line" },
  workNoProjects: { zh: "还没有项目文件夹，先在上方输入一个路径。", en: "No project folders yet. Enter a folder path above." },
  workNoConvs: { zh: "这个项目文件夹里还没有对话任务。", en: "No project conversations in this folder yet." },
  checkUpdate: { zh: "检查更新", en: "Check update" },
  updateChecking: { zh: "正在检查更新…", en: "Checking for updates…" },
  updateUpToDate: { zh: "已是最新版本。", en: "Already up to date." },
  updateAvailableRelease: { zh: "发现新版本 {latest}（当前 {current}）", en: "New version {latest} available (current {current})" },
  updateAvailableGit: { zh: "发现 {n} 个新更新（{current} → {latest}）", en: "{n} update(s) available ({current} → {latest})" },
  updateApplyBtn: { zh: "立即更新并重启", en: "Update & restart" },
  updateApplying: { zh: "正在更新…", en: "Updating…" },
  updateDownloadBtn: { zh: "下载新版本", en: "Download release" },
  updateLaterBtn: { zh: "稍后", en: "Later" },
  homePlaceholder: { zh: "提问、吩咐任务或输入 /status…  回车发送 · Shift+回车换行", en: "Ask anything, follow up, or say “status”…  Enter sends · Shift+Enter for a new line" },
  freshPlaceholder: { zh: "描述你想开始的新任务…  回车发送 · Shift+回车换行", en: "Describe the new task…  Enter sends · Shift+Enter for a new line" },
  followUpPlaceholder: { zh: "继续在这个对话中追问…", en: "Follow up here. It continues this task with what it already knows." },
  workingPlaceholder: { zh: "任务正在处理中，你的消息会在下一轮送达；勾选上方可立即打断改向。", en: "It is working; your message reaches it on its next turn. Tick the box to stop the current run and redirect." },
  welcomeTitle: { zh: "有什么我可以帮你分担的？", en: "What should we take off your plate?" },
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
  set("#brand-home .name", "VicBot");
  document.getElementById("brand-home")?.setAttribute("title", "VicBot Home");
  set("#work-projects-title", t("workProjectsTitle"));
  set("#work-shared-mem", t("sharedMemory"));
  set("#work-bar-shared", t("sharedMemory"));
  set("#work-bar-go", t("workUseDir"));
  const workBarInput = document.getElementById("work-bar-input") as HTMLInputElement | null;
  if (workBarInput) workBarInput.placeholder = t("workCwdPlaceholder");
  set("#watches-btn span", t("watches"));
  set("#library-btn span", t("library"));
  set("#paper-btn span", t("paperInbox"));
  set("#files-btn span", t("files"));
  set("#market-btn span", t("market"));
  set("#usage-btn span", t("spend"));
  set("#status-btn", t("status"));
  set("#update-check-btn", t("checkUpdate"));
  set("#update-apply-btn", t("updateApplyBtn"));
  set("#update-download-link", t("updateDownloadBtn"));
  set("#update-later-btn", t("updateLaterBtn"));
  set("#devices-btn", t("devices"));
  set("#devices h3", t("devices"));
  set("#devices button[value=close]", t("close"));
  set("#new-code", t("devicePairCode"));
  set("#code-scope option[value=standard]", t("deviceScopeStandard"));
  set("#code-scope option[value=notify]", t("deviceScopeNotify"));
  set("#code-scope option[value=full]", t("deviceScopeFull"));
  set("#host-btn", t("hostConnect"));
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
  set("#engine-role-help", t("settingsRolePreferenceHelp"));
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
  set("#library-import-btn", t("importPaperBtn"));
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
