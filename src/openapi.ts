import { PORT, VERSION } from "./config";

/**
 * The HTTP contract is generated from the daemon's real route table. Handlers carry only their
 * scope; the operation prose and schemas live here. `tests/api-contract.test.ts` fails when a route
 * is added without an operation, when the scope differs, or when a documented path no longer exists.
 *
 * This is deliberately not a second server definition: routes() stays the source of truth for what
 * is served, and this module describes those same handlers.
 */

export type RouteScope = "open" | "paired" | "standard" | "full";

const ROUTE_META = new WeakMap<object, RouteScope>();

/** Attach the minimum device scope to a route handler without changing how Bun dispatches it. */
export function markRoute<T extends object>(handler: T, scope: RouteScope): T {
  ROUTE_META.set(handler, scope);
  return handler;
}

export interface RouteDescriptor {
  method: string;
  path: string;
  scope: RouteScope;
}

const METHODS = new Set(["get", "post", "put", "patch", "delete", "head", "options"]);

/**
 * Enumerate the daemon's API routes, including /healthz. PWA/static routes are not part of the
 * contract. A bare function handler is documented as GET; that is how clients use /v1/stream.
 */
export function describeRoutes(routeMap: Record<string, unknown>): RouteDescriptor[] {
  const out: RouteDescriptor[] = [];
  for (const [path, entry] of Object.entries(routeMap)) {
    if (path !== "/healthz" && !path.startsWith("/v1/")) continue;
    if (typeof entry === "function") {
      out.push({ method: "GET", path, scope: ROUTE_META.get(entry) ?? "paired" });
      continue;
    }
    if (!entry || typeof entry !== "object") continue;
    for (const [method, handler] of Object.entries(entry as Record<string, unknown>)) {
      if (!METHODS.has(method.toLowerCase()) || typeof handler !== "function") continue;
      out.push({ method: method.toUpperCase(), path, scope: ROUTE_META.get(handler) ?? "paired" });
    }
  }
  return out.sort((a, b) => (a.path === b.path ? a.method.localeCompare(b.method) : a.path.localeCompare(b.path)));
}

const openApiPath = (path: string) => path.replace(/:([A-Za-z0-9_]+)/g, "{$1}");

function operationId(method: string, path: string): string {
  const parts = path.replace(/[{}]/g, "").split("/").filter(Boolean);
  return (
    method.toLowerCase() +
    parts
      .map((part, index) => (index === 0 ? part : part.charAt(0).toUpperCase() + part.slice(1)))
      .join("")
      .replace(/[^A-Za-z0-9]/g, "")
  );
}

const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const arr = (items: unknown) => ({ type: "array", items });
const string = (description?: string) => ({ type: "string", ...(description ? { description } : {}) });
const integer = (description?: string) => ({ type: "integer", ...(description ? { description } : {}) });
const number = (description?: string) => ({ type: "number", ...(description ? { description } : {}) });
const boolean = (description?: string) => ({ type: "boolean", ...(description ? { description } : {}) });
const nullable = (schema: Record<string, unknown>) => {
  if (typeof schema.type === "string") {
    return { type: [schema.type, "null"], ...Object.fromEntries(Object.entries(schema).filter(([key]) => key !== "type")) };
  }
  return { oneOf: [schema, { type: "null" }] };
};
const object = (properties: Record<string, unknown>, required: string[] = [], description?: string) => ({
  type: "object",
  ...(description ? { description } : {}),
  properties,
  ...(required.length ? { required } : {}),
  additionalProperties: true,
});
const closedObject = (properties: Record<string, unknown>, required: string[] = [], description?: string) => ({
  ...object(properties, required, description),
  additionalProperties: false,
});

const enums = {
  Route: { type: "string", enum: ["explore", "build", "operate"] },
  Effort: { type: "string", enum: ["quick", "standard", "deep"] },
  Shape: { type: "string", enum: ["single", "orchestrated", "designated"] },
  Trust: { type: "string", enum: ["read", "workspace", "full"] },
  Mode: { type: "string", enum: ["interactive", "unattended"] },
  Role: { type: "string", enum: ["explore", "build", "operate", "chat", "triage", "verify", "chair", "tune"] },
  HarnessRole: { type: "string", enum: ["worker", "verify", "chair", "tune"] },
  Status: {
    type: "string",
    enum: ["needs_route", "queued", "working", "waiting_approval", "waiting_input", "waiting_child", "waiting_timer", "verifying", "done", "blocked", "failed", "cancelled"],
  },
  RunPurpose: { type: "string", enum: ["work", "continue", "rework", "verdict", "verify", "chair", "tune"] },
  PromptKind: { type: "string", enum: ["bundle", "delta", "recovery"] },
  Decision: { type: "string", enum: ["pass", "rework", "fail", "human", "overflow", "handoff"] },
  VerdictSource: { type: "string", enum: ["file", "tag", "missing"] },
  SavedSourceStatus: { type: "string", enum: ["unchecked", "reachable", "unreadable", "blocked", "failed"] },
  SavedSourceOrigin: { type: "string", enum: ["manual", "observed", "reported", "cited"] },
  PaperProvider: { type: "string", enum: ["openalex", "crossref", "pubmed"] },
  PaperLookupKind: { type: "string", enum: ["doi", "url", "title", "author", "topic", "keywords"] },
  AttachmentStatus: { type: "string", enum: ["pending", "ready", "empty", "failed"] },
  MarketOrigin: { type: "string", enum: ["bundled", "local", "remote"] },
  MarketToolKind: { type: "string", enum: ["library", "cli", "service", "dataset", "other"] },
  WatchCadence: { type: "string", enum: ["daily", "weekly"] },
  WatchDelivery: { type: "string", enum: ["none", "telegram"] },
  TemplateStatus: { type: "string", enum: ["active", "candidate", "retired"] },
  CardKind: { type: "string", enum: ["route", "question", "budget", "blocked", "contradiction", "approval", "result", "idea", "proposal", "plugin", "telemetry", "update"] },
  DecisionKind: { type: "string", enum: ["card", "task", "manual"] },
  MemoryArea: { type: "string", enum: ["research", "life", "general"] },
  MemoryOrigin: { type: "string", enum: ["person", "model", "plugin", "external", "legacy"] },
  FrameReason: {
    type: "string",
    enum: ["explicit", "context", "quote", "mention", "followup", "similar", "ack", "new", "asked-new", "chosen", "stopped", "split", "merged"],
  },
};

const schemas: Record<string, unknown> = {
  ...enums,
  Error: closedObject({ error: string() }, ["error"], "The JSON error envelope returned by api handlers. A bad Host or Origin is rejected as plain text before an api handler runs."),
  Scope: { type: "string", enum: ["full", "standard", "notify"], description: "Device authority. full includes standard; standard includes notify. The loopback machine actor is always full unless VICBOT_LOCAL_TRUST=0." },
  Health: closedObject(
    {
      ok: boolean(),
      version: string(),
      pid: integer(),
      uptimeSec: integer(),
      busy: integer("Worker slots currently running."),
    },
    ["ok", "version", "pid", "uptimeSec", "busy"],
    "Liveness response. Reveals no private data.",
  ),
  Budget: closedObject({ toolCalls: integer(), minutes: integer(), cost: number() }, ["toolCalls", "minutes", "cost"]),
  HarnessHealth: object(
    {
      state: { type: "string", enum: ["ok", "degraded", "blocked", "trial"], description: "ok, degraded after one or two start failures, blocked during a cooldown, or trial after the cooldown elapsed." },
      failures: integer("Consecutive start failures since the last successful start."),
      problem: nullable({ type: "string", description: "The last start problem, clipped for display." }),
      retryAt: nullable({ type: "integer", description: "Epoch milliseconds when a blocked harness becomes trial-eligible; null unless blocked." }),
      retryInMs: integer("Milliseconds until retryAt; zero unless blocked."),
      lastFailureAt: nullable({ type: "integer" }),
    },
    ["state", "failures", "problem", "retryAt", "retryInMs", "lastFailureAt"],
    "In-memory start-failure health. Cleared by a meaningful event, a successful reload or a restart.",
  ),
  Harness: object(
    {
      id: string(),
      name: string(),
      available: boolean("Selectable now: probe-available and not paused by the start-failure breaker."),
      probeAvailable: boolean("The harness command answered its probe."),
      version: nullable({ type: "string" }),
      problem: nullable({ type: "string" }),
      health: ref("HarnessHealth"),
      routes: arr(ref("Route")),
      roles: arr(ref("HarnessRole")),
      capabilities: { type: "object", additionalProperties: true, description: "Declared by the harness manifest; for example whether it serves the web." },
      serves: arr({ type: "object", additionalProperties: true }),
    },
    ["id", "name", "available", "probeAvailable", "version", "problem", "health", "routes", "roles", "capabilities", "serves"],
  ),
  Meta: object(
    {
      version: string(),
      you: closedObject({ device: string(), scope: ref("Scope") }, ["device", "scope"], "The authenticated actor. A loopback request is device \"local\"."),
      harness: arr(ref("Harness")),
      harnesses: { ...arr(ref("Harness")), deprecated: true, description: "Pre-rename alias of `harness`; the same array. New clients read `harness`." },
      mapping: { type: "object", description: "Route/effort key to selected harness id, or null.", additionalProperties: { type: ["string", "null"] } },
      bounds: closedObject({ quick: ref("Budget"), standard: ref("Budget"), deep: ref("Budget") }, ["quick", "standard", "deep"]),
      limits: closedObject({ handoffHops: integer(), renewals: integer(), planChildren: integer() }, ["handoffHops", "renewals", "planChildren"]),
      threshold: number(),
      capabilities: object(
        {
          attachments: closedObject(
            { enabled: boolean(), maxFiles: integer(), maxPerTask: integer(), maxFileBytes: integer(), accepted: arr(string()) },
            ["enabled", "maxFiles", "maxPerTask", "maxFileBytes", "accepted"],
          ),
          usage: boolean(),
          decisions: boolean(),
          integrations: boolean(),
          transcription: closedObject(
            {
              enabled: boolean("A transcription endpoint is configured; the microphone control should be shown."),
              maxBytes: integer("Largest accepted recording."),
              model: nullable({ type: "string", description: "Provider model name, or null when transcription is off." }),
            },
            ["enabled", "maxBytes", "model"],
          ),
          snapshots: closedObject({ enabled: boolean("The daemon-wide default for newly created tasks; a task can still opt in or out.") }, ["enabled"]),
        },
        ["attachments", "usage", "decisions"],
      ),
      telegram: boolean(),
      wechat: boolean(),
      wecomKf: boolean(),
      weixinBot: boolean(),
      market: closedObject({ installed: integer(), enabled: integer() }, ["installed", "enabled"]),
    },
    ["version", "you", "harness", "mapping", "bounds", "limits", "threshold", "capabilities", "telegram", "wechat", "wecomKf", "weixinBot", "market"],
  ),
  BrowserHandoff: closedObject(
    { reason: ref("BrowserHandoffReason"), requestedAt: integer(), url: string("Page origin and path, with query and fragment omitted."), title: string() },
    ["reason", "requestedAt", "url", "title"],
  ),
  BrowserHandoffReason: { type: "string", enum: ["sign-in", "mfa", "consent", "captcha", "review", "other"] },
  BrowserSession: closedObject(
    { taskId: string(), headful: boolean(), url: nullable({ type: "string" }), openedAt: integer(), lastUsed: integer(), handoff: nullable(ref("BrowserHandoff")) },
    ["taskId", "headful", "url", "openedAt", "lastUsed", "handoff"],
    "One open browser, held by the daemon. Tokens and profile paths are not exposed.",
  ),
  Alarm: closedObject(
    { id: integer(), title: string(), goal: string(), cadence: { type: "string", enum: ["once", "daily", "weekly"] }, atMinute: integer(), weekday: { type: ["integer", "null"] }, status: { type: "string", enum: ["armed", "paused", "done"] }, route: ref("Route"), effort: ref("Effort"), nextAt: integer(), lastRunAt: nullable(integer()), lastTaskId: nullable(string()), lastNote: nullable(string()), createdAt: integer(), updatedAt: integer() },
    ["id", "title", "goal", "cadence", "atMinute", "weekday", "status", "route", "effort", "nextAt", "lastRunAt", "lastTaskId", "lastNote", "createdAt", "updatedAt"],
  ),
  NewAlarm: closedObject(
    { title: string(), goal: string(), cadence: { type: "string", enum: ["once", "daily", "weekly"] }, at: string("HH:MM for daily/weekly, or an ISO local datetime for once."), weekday: { type: ["integer", "null"] }, route: ref("Route"), effort: ref("Effort") },
    ["title", "goal", "cadence", "at"],
  ),
  AlarmView: closedObject({ alarms: arr(ref("Alarm")), timeZone: string() }, ["alarms", "timeZone"]),
  AlarmPluginView: closedObject({ installed: boolean(), count: integer(), armed: integer() }, ["installed", "count", "armed"]),
  LibraryImportView: closedObject({ installed: boolean() }, ["installed"]),
  LibraryImportResult: closedObject({ imported: integer(), merged: integer(), skipped: integer(), errors: arr(string()) }, ["imported", "merged", "skipped", "errors"]),
  MailAccount: closedObject(
    { id: string(), provider: string(), email: string(), label: string(), connected: boolean(), createdAt: integer() },
    ["id", "provider", "email", "label", "connected", "createdAt"],
  ),
  /** A concept the knowledge graph knows about. */
  KeywordNode: closedObject(
    {
      id: string(),
      label: string("The display name. A person can rename it; the id never changes."),
      kind: { type: "string", enum: ["topic", "method", "dataset", "tool", "person", "venue", "field"] },
      aliases: arr(string("Every surface form that resolves to this node.")),
      confirmed: boolean("A person chose or typed it. An unconfirmed node is only an extraction guess."),
      pinned: boolean(),
      hidden: boolean("Removed from the list and from later offers."),
      createdAt: integer(),
      updatedAt: integer(),
      notes: integer(),
      tasks: integer(),
      library: integer(),
      mentions: integer(),
      lastAt: integer(),
    },
    ["id", "label", "kind", "aliases", "confirmed", "pinned", "hidden", "createdAt", "updatedAt", "notes", "tasks", "library", "mentions", "lastAt"],
  ),
  KeywordProposalItem: closedObject(
    { label: string(), selected: boolean("Pre-selected; kept unless the person removes it."), known: boolean("It already named a known concept.") },
    ["label", "selected", "known"],
  ),
  KeywordProposal: closedObject(
    {
      id: string(),
      status: { type: "string", enum: ["open", "saved", "skipped"] },
      items: arr(ref("KeywordProposalItem")),
    },
    ["id", "status", "items"],
    "The keyword offer that rides on one answer: at most ten labels, pre-selected, plus whatever the person types.",
  ),
  KeywordSource: closedObject(
    {
      source: { type: "string", enum: ["task", "note", "library"] },
      ref: string("The conversation id, note id or saved-source id."),
      title: string(),
      snippet: string("The sentence it appeared in."),
      weight: number("Salience. A person's own words weigh more than a model answer."),
      origin: { type: "string", enum: ["person", "auto"] },
      ts: integer(),
    },
    ["source", "ref", "title", "snippet", "weight", "origin", "ts"],
  ),
  KeywordDetail: closedObject(
    {
      node: ref("KeywordNode"),
      notes: arr(ref("KeywordSource")),
      tasks: arr(ref("KeywordSource")),
      library: arr(ref("KeywordSource")),
      related: arr(
        closedObject(
          { id: string(), label: string(), together: number("How many records mention both.") },
          ["id", "label", "together"],
        ),
      ),
      timeline: arr(closedObject({ month: string("YYYY-MM in the host timezone."), count: integer() }, ["month", "count"])),
      open: arr(
        closedObject({ id: string(), title: string(), status: string() }, ["id", "title", "status"]),
        ),
      truncated: boolean(),
    },
    ["node", "notes", "tasks", "library", "related", "timeline", "open", "truncated"],
  ),
  KeywordProposalAnswer: object(
    {
      selected: arr(string("Every label kept, including the pre-selected ones left alone.")),
      custom: arr(string("Labels the person typed. Always kept at full weight.")),
      explicit: arr(string("The labels the person clicked or typed, as opposed to the pre-selected ones.")),
      skipped: boolean(),
    },
    ["selected"],
  ),
  KeywordNodeInput: object(
    {
      label: string("A new display name; the id does not change and the old label becomes an alias."),
      kind: { type: "string", enum: ["topic", "method", "dataset", "tool", "person", "venue", "field"] },
      confirmed: boolean("Mark a candidate as a concept, or take that back."),
      pinned: boolean(),
      hidden: boolean(),
    },
    [],
  ),
  KeywordListView: closedObject(
    {
      nodes: arr(ref("KeywordNode")),
      total: integer(),
      truncated: boolean(),
      single: integer("Unconfirmed concepts seen only once: kept out of the list but counted."),
      generated: nullable(integer("When the graph was last rebuilt, or null.")),
    },
    ["nodes", "total", "truncated", "single", "generated"],
  ),
  MailProviderNote: closedObject({ provider: string(), note: string() }, ["provider", "note"]),
  /** A sign-in that is waiting for a phone: the URL, its QR, and the code a device flow needs typed. */
  ScanOffer: closedObject(
    {
      id: string("Opaque id for polling; bound to the connector that started it."),
      provider: string(),
      url: string("What the QR encodes."),
      qr: string("PNG data URL."),
      code: nullable(string("A short code to type after scanning, for device-code flows.")),
      expiresAt: integer(),
      instruction: string(),
    },
    ["id", "provider", "url", "qr", "code", "expiresAt", "instruction"],
  ),
  ScanStatus: closedObject(
    { state: { type: "string", enum: ["pending", "done", "error", "expired"] }, detail: nullable(string()) },
    ["state", "detail"],
  ),
  MailScan: closedObject(
    { id: string(), provider: string(), url: string(), qr: string(), code: nullable(string()), expiresAt: integer() },
    ["id", "provider", "url", "qr", "code", "expiresAt"],
  ),
  MailView: closedObject(
    {
      installed: boolean(),
      accounts: arr(ref("MailAccount")),
      providers: arr(ref("MailProviderNote")),
      outlookReady: boolean(),
      scans: arr(ref("MailScan")),
    },
    ["installed", "accounts", "providers", "outlookReady", "scans"],
    "The optional mailbox plugin: whether it is installed, its accounts without secrets, how each provider signs in, and any sign-in already waiting for a scan.",
  ),
  TelegramChatRef: closedObject({ id: string(), private: boolean() }, ["id", "private"]),
  TelegramConnectorView: closedObject(
    {
      installed: boolean(),
      configured: boolean(),
      bot: nullable(closedObject({ username: string(), name: string() }, ["username", "name"])),
      chats: arr(ref("TelegramChatRef")),
      api: string(),
      pollSec: nullable(integer()),
      problem: nullable(string()),
    },
    ["installed", "configured", "bot", "chats", "api", "pollSec", "problem"],
    "The Telegram plugin: installation, whether a bot token exists, its identity when it could be read, and the allowlisted chats.",
  ),
  TelegramAction: object(
    { type: string("token, scan-start, scan-status, scan-cancel or chat-remove."), token: string(), id: string(), chat: string() },
    ["type"],
  ),
  FeishuUserRef: closedObject({ openId: string(), name: string(), boundAt: integer() }, ["openId", "name", "boundAt"]),
  FeishuConnectorView: closedObject(
    {
      installed: boolean(),
      configured: boolean(),
      bot: nullable(closedObject({ name: string(), openId: string() }, ["name", "openId"])),
      users: arr(ref("FeishuUserRef")),
      webhookUrl: string("The URL to register as the event subscription."),
      redirectUrl: string("The URL to register as a redirect URI for the scan."),
      publicUrl: string("The origin both URLs are built from; the public-url action sets it."),
      reach: { type: "string", enum: ["public", "private", "loopback"], description: "How far a Feishu server can reach publicUrl." },
      pinnedByEnv: boolean("True when VICBOT_PUBLIC_URL decides the address, so saving one here has no effect."),
      verification: nullable({ type: "string", enum: ["token", "encrypted"] }),
      problem: nullable(string()),
    },
    ["installed", "configured", "bot", "users", "webhookUrl", "redirectUrl", "publicUrl", "reach", "pinnedByEnv", "verification", "problem"],
    "The Feishu plugin: installation, its bot identity, bound open ids, the URLs Feishu must call, and how events are verified.",
  ),
  FeishuAction: object(
    {
      type: string("save-app, public-url, scan-start, scan-status, scan-cancel, bind-code or unbind."),
      url: string("The public origin, for public-url. Loopback is refused; X additionally refuses plain http."),
      appId: string(),
      appSecret: string(),
      verificationToken: string(),
      encryptKey: string(),
      id: string(),
      code: string(),
      openId: string(),
    },
    ["type"],
  ),
  XConnectorView: closedObject(
    {
      installed: boolean(),
      configured: boolean(),
      connected: boolean(),
      user: nullable(closedObject({ id: string(), username: string(), name: string() }, ["id", "username", "name"])),
      callbackUrl: string("The URL to register in the X developer portal."),
      publicUrl: string("The origin the callback is built from."),
      reach: { type: "string", enum: ["public", "private", "loopback"], description: "How far an X server can reach publicUrl." },
      pinnedByEnv: boolean("True when VICBOT_PUBLIC_URL decides the address."),
      scopes: arr(string()),
      problem: nullable(string()),
    },
    ["installed", "configured", "connected", "user", "callbackUrl", "publicUrl", "reach", "pinnedByEnv", "scopes", "problem"],
    "The X plugin: installation, whether a client id exists, the authorized account, and the callback it must be registered with.",
  ),
  XAction: object(
    { type: string("save-client, public-url, scan-start, scan-status, scan-cancel, disconnect, post or timeline."), url: string("The public origin, for public-url; X refuses a plain-http one."), clientId: string(), clientSecret: string(), id: string(), text: string(), limit: integer() },
    ["type"],
  ),
  MailAction: {
    description: "One mailbox action. Every action needs a full-scope device. The CLI's own `qq-login-*` actions share this body and are not part of the panel's flow.",
    oneOf: [
      closedObject({ type: { const: "install" }, installed: boolean() }, ["type", "installed"]),
      closedObject(
        {
          type: { const: "account-add" },
          provider: { type: "string", enum: ["qq", "gmail", "outlook", "custom"] },
          email: string(),
          label: string(),
          password: string("QQ authorization code, Gmail app password, or a custom IMAP password. Outlook stores no password."),
          imap: closedObject({ host: string(), port: integer() }, ["host", "port"]),
          smtp: closedObject({ host: string(), port: integer() }, ["host", "port"]),
        },
        ["type", "provider", "email"],
      ),
      closedObject({ type: { const: "account-remove" }, account: string() }, ["type", "account"]),
      closedObject({ type: { const: "test" }, account: string() }, ["type", "account"]),
      closedObject({ type: { const: "mark" }, account: string(), uid: string(), read: boolean(), folder: string() }, ["type", "account", "uid", "read"]),
      closedObject({ type: { const: "move" }, account: string(), uid: string(), to: string(), folder: string() }, ["type", "account", "uid", "to"]),
      closedObject(
        { type: { const: "send" }, account: string(), to: arr(string()), cc: arr(string()), subject: string(), text: string() },
        ["type", "account", "to", "subject", "text"],
      ),
      closedObject(
        { type: { const: "scan-start" }, provider: { type: "string", enum: ["outlook", "qq-oauth"] } },
        ["type", "provider"],
      ),
      closedObject(
        { type: { const: "scan-status" }, provider: { type: "string", enum: ["outlook", "qq-oauth"] }, id: string() },
        ["type", "provider", "id"],
      ),
      closedObject(
        { type: { const: "scan-cancel" }, provider: { type: "string", enum: ["outlook", "qq-oauth"] }, id: string() },
        ["type", "provider", "id"],
      ),
      closedObject(
        {
          type: { const: "outlook-client" },
          clientId: string("The Azure application (client) id, or an empty string to clear it. An id saved here is what the device-code scan uses when VICBOT_OUTLOOK_CLIENT_ID is unset."),
        },
        ["type"],
      ),
    ],
  },
  BrowserView: closedObject(
    { enabled: boolean(), engine: { type: "string", enum: ["ego", "playwright"], description: "ego drives the ego lite browser through its TaskSpace API and shares that browser's profile cookies across tasks; playwright drives an installed Chrome, Chromium or Edge with a profile per task." }, maxSessions: integer(), sessions: arr(ref("BrowserSession")) },
    ["enabled", "engine", "maxSessions", "sessions"],
    "Whether the browser capability is on, which engine drives it, and which task sessions are open.",
  ),
  BrowserResult: closedObject(
    {
      ok: { type: "boolean", const: true },
      action: string(),
      text: string("The page view, status text or result, written for a model and a person to read."),
      url: nullable({ type: "string" }),
      title: nullable({ type: "string" }),
      refs: integer("Refs in the returned snapshot, e.g. e1…eN. They expire on the next snapshot or navigation."),
      truncated: boolean(),
      handoff: nullable(ref("BrowserHandoff")),
    },
    ["ok", "action", "text", "url", "title", "refs", "truncated", "handoff"],
  ),
  BrowserActionInput: object(
    {
      taskId: string("Required for a paired device, ignored for a per-run browser grant."),
      url: string("For open: an absolute URL, or a path relative to the current page."),
      ref: string("For click, fill, select and press: a ref from the latest snapshot."),
      text: string("For fill, or the text to wait for."),
      value: string("For select."),
      key: string("For press, such as Enter."),
      ms: integer("For wait: 100–15000."),
      name: string("For screenshot: a short file name."),
      fullPage: boolean(),
      index: integer("For switch: a page index from status."),
      reason: ref("BrowserHandoffReason"),
      cardId: string("For paired resume: the handoff card being confirmed."),
    },
    [],
    "One browser action. Only the fields the named action needs are read.",
  ),
  BrowserSetting: closedObject({ enabled: boolean(), mode: { type: "string", enum: ["headless", "headful"] } }, ["enabled"], "The person's switch for one task."),
  BrowserSettingResult: object({ task: ref("Task"), browser: ref("BrowserView") }, ["task", "browser"], "The updated task and the daemon's open sessions."),
  Task: object(
    {
      id: string(),
      title: string(),
      goal: string(),
      contract: ref("Contract"),
      contractTier: { type: "string", enum: ["auto", "edited"] },
      shape: ref("Shape"),
      route: nullable(ref("Route")),
      effort: ref("Effort"),
      trust: ref("Trust"),
      ceiling: ref("Trust"),
      mode: ref("Mode"),
      role: ref("Role"),
      status: ref("Status"),
      statusReason: nullable({ type: "string" }),
      pause: { oneOf: [ref("TaskPause"), { type: "null" }] },
      rootId: string(),
      parentId: nullable({ type: "string" }),
      depth: integer(),
      planKey: nullable({ type: "string" }),
      dependsOn: arr(string()),
      cwd: string(),
      harness: nullable({ type: "string" }),
      designated: nullable({ type: "string" }),
      web: boolean("Present when the task needs current facts from the web."),
      snapshot: boolean("The task's explicit workspace-snapshot choice. False is an explicit opt-out; absent means the daemon default applies at creation. Children inherit it."),
      visited: arr(ref("Route")),
      escalated: boolean(),
      renewals: integer(),
      reworks: integer(),
      loopTrips: integer(),
      meta: { type: "object", additionalProperties: { type: "string" } },
      budget: ref("Budget"),
      used: ref("Budget"),
      result: nullable({ type: "string" }),
      tokens: number(),
      cacheRead: number(),
      inputTokens: number(),
      cost: number(),
      createdAt: integer(),
      updatedAt: integer(),
    },
    [
      "id",
      "title",
      "goal",
      "contract",
      "contractTier",
      "shape",
      "route",
      "effort",
      "trust",
      "ceiling",
      "mode",
      "role",
      "status",
      "statusReason",
      "rootId",
      "parentId",
      "depth",
      "planKey",
      "dependsOn",
      "cwd",
      "harness",
      "designated",
      "visited",
      "escalated",
      "renewals",
      "reworks",
      "loopTrips",
      "meta",
      "budget",
      "used",
      "result",
      "tokens",
      "cacheRead",
      "inputTokens",
      "cost",
      "createdAt",
      "updatedAt",
    ],
  ),
  TaskPause: closedObject(
    {
      source: { type: "string", enum: ["daily-cap", "harness", "review", "budget", "quota", "auth", "usage", "approval", "browser"] },
      checkpoint: { type: "string", enum: ["route", "work", "synthesize", "verify", "discussion"] },
      reason: string(),
      autoResume: boolean(),
      retryAt: { oneOf: [integer(), { type: "null" }] },
      nextCheckAt: { oneOf: [integer(), { type: "null" }] },
      resumeEvent: closedObject({ kind: { type: "string", enum: ["start", "verify", "child", "continue"] }, payload: { type: "object", additionalProperties: true } }, ["kind"]),
      createdAt: integer(),
    },
    ["source", "checkpoint", "reason", "autoResume", "retryAt", "nextCheckAt", "resumeEvent", "createdAt"],
  ),
  SnapshotChange: closedObject({ path: string(), kind: { type: "string", enum: ["added", "modified", "deleted"] }, detail: { type: "string", enum: ["content", "mode", "type", "target"] } }, ["path", "kind"]),
  SnapshotChanges: closedObject(
    {
      observedAt: integer(),
      complete: boolean("False when the folder could not be fully scanned; the counts and paths then cover only what was observed."),
      reason: nullable({ type: "string" }),
      added: integer("Paths present after the run but not at capture, including directories."),
      modified: integer("Paths present in both whose content, mode, symlink target or entry type changed."),
      deleted: integer("Paths present at capture but not after the run, including directories."),
      paths: arr(ref("SnapshotChange")),
      truncated: boolean("True when the path list was capped; the counts still cover the whole scan."),
    },
    ["observedAt", "complete", "reason", "added", "modified", "deleted", "paths", "truncated"],
  ),
  SnapshotRef: closedObject(
    {
      id: string(),
      taskId: string(),
      runId: string(),
      cwd: string(),
      createdAt: integer(),
      complete: boolean(),
      files: integer(),
      dirs: integer(),
      bytes: integer(),
      excluded: integer("Directories pruned by name, such as .git or node_modules."),
      skipped: integer("Paths that were not regular files or symlinks and were not compared."),
      changes: { oneOf: [ref("SnapshotChanges"), { type: "null" }] },
    },
    ["id", "taskId", "runId", "cwd", "createdAt", "complete", "files", "dirs", "bytes", "excluded", "skipped", "changes"],
  ),
  SnapshotFile: closedObject({ path: string(), kind: { type: "string", enum: ["file", "symlink"] }, size: integer(), mode: integer(), target: string("Link target for a symlink.") }, ["path", "kind", "size", "mode"]),
  SnapshotSkipped: closedObject({ path: string(), reason: string() }, ["path", "reason"]),
  SnapshotDetail: closedObject(
    {
      snapshot: ref("SnapshotRef"),
      id: string(),
      taskId: string(),
      runId: string(),
      cwd: string(),
      createdAt: integer(),
      complete: boolean(),
      bytes: integer(),
      files: arr(ref("SnapshotFile")),
      filesTruncated: boolean(),
      dirs: arr(string()),
      dirsTruncated: boolean(),
      skipped: arr(ref("SnapshotSkipped")),
      excluded: arr(string()),
      pathsTruncated: boolean(),
    },
    ["snapshot", "id", "taskId", "runId", "cwd", "createdAt", "complete", "bytes", "files", "filesTruncated", "dirs", "dirsTruncated", "skipped", "excluded", "pathsTruncated"],
  ),
  RestoreActionPath: closedObject(
    {
      path: string(),
      action: { type: "string", enum: ["write", "delete", "mkdir", "rmdir", "keep"] },
      kind: { type: "string", enum: ["file", "symlink", "dir"] },
    },
    ["path", "action", "kind"],
  ),
  RestoreBlocker: closedObject(
    {
      kind: { type: "string", enum: ["capture", "cwd", "scan", "special", "conflict", "blob"] },
      message: string(),
    },
    ["kind", "message"],
  ),
  RestoreBlobIssue: closedObject(
    { path: string(), reason: { type: "string", enum: ["missing", "unreadable", "unsafe", "corrupt", "too-large"] } },
    ["path", "reason"],
  ),
  RestorePreview: closedObject(
    {
      taskId: string(),
      runId: string(),
      capture: closedObject({ cwd: string(), createdAt: integer(), files: integer(), dirs: integer(), bytes: integer() }, ["cwd", "createdAt", "files", "dirs", "bytes"]),
      observedAt: integer(),
      complete: boolean(),
      blockers: arr(ref("RestoreBlocker")),
      actions: closedObject({ write: integer(), delete: integer(), mkdir: integer(), rmdir: integer(), keep: integer(), unchanged: integer() }, ["write", "delete", "mkdir", "rmdir", "keep", "unchanged"]),
      paths: arr(ref("RestoreActionPath")),
      truncated: boolean(),
      blobs: closedObject({ checked: integer(), ok: integer(), bytes: integer(), issues: arr(ref("RestoreBlobIssue")), issueCount: integer() }, ["checked", "ok", "bytes", "issues", "issueCount"]),
      note: string(),
    },
    ["taskId", "runId", "capture", "observedAt", "complete", "blockers", "actions", "paths", "truncated", "blobs", "note"],
    "A read-only restore plan. Nothing has been changed. complete is true when no blocker was found. The path list is bounded; the counts cover the whole plan.",
  ),
  Contract: closedObject({ acceptance: arr(ref("Check")), constraints: arr(string()), artifacts: arr(string()) }, ["acceptance", "constraints", "artifacts"]),
  Check: {
    description: "One acceptance check. cmd, test and human checks are host actions; citations, retrieval and support inspect the answer or fetch cited pages.",
    oneOf: [
      closedObject({ id: string(), kind: { const: "cmd" }, cmd: string(), timeoutSec: integer(), expectExit: integer("The required exit code; defaults to 0."), readonly: boolean("When true, the command must not change a declared artifact; a preview/dry-run check.") }, ["id", "kind", "cmd"]),
      closedObject({ id: string(), kind: { const: "test" }, cmd: string(), timeoutSec: integer(), expectExit: integer("The required exit code; defaults to 0."), readonly: boolean("When true, the command must not change a declared artifact; a preview/dry-run check.") }, ["id", "kind", "cmd"]),
      closedObject({ id: string(), kind: { const: "file" }, path: string(), contains: string(), sha256: string("When set, the file must have this SHA-256.") }, ["id", "kind", "path"]),
      closedObject({ id: string(), kind: { const: "artifact" }, path: string(), sha256: string("When set, the artifact must have this SHA-256."), minBytes: integer() }, ["id", "kind", "path"]),
      closedObject({
        id: string(), kind: { const: "table" }, path: string(), rows: integer("Expected data rows, excluding the header."),
        unique: { type: "object", additionalProperties: { type: "integer" }, description: "Column name → expected number of distinct non-empty values." },
        required: arr(string()), delimiter: string("A single character, or \"tab\"."),
      }, ["id", "kind", "path"]),
      closedObject({ id: string(), kind: { const: "citations" }, minCoverage: number(), allowEmpty: boolean() }, ["id", "kind", "minCoverage"]),
      closedObject({ id: string(), kind: { const: "retrieval" }, minCoverage: number(), maxPages: integer() }, ["id", "kind", "minCoverage"]),
      closedObject({ id: string(), kind: { const: "support" }, minSupport: number(), maxClaims: integer(), maxPages: integer(), allowEmpty: boolean() }, ["id", "kind", "minSupport"]),
      closedObject({ id: string(), kind: { const: "judge" }, rubric: string() }, ["id", "kind", "rubric"]),
      closedObject({ id: string(), kind: { const: "article-understanding" } }, ["id", "kind"]),
      closedObject({ id: string(), kind: { const: "article-brief" } }, ["id", "kind"]),
      closedObject({ id: string(), kind: { const: "capability" }, capability: string(), check: string() }, ["id", "kind", "capability", "check"]),
      closedObject({ id: string(), kind: { const: "human" }, ask: string() }, ["id", "kind", "ask"]),
    ],
  },
  Usage: closedObject({ input: number(), output: number(), cacheRead: number(), cost: number() }, ["input", "output", "cacheRead", "cost"]),
  Verdict: object(
    {
      decision: ref("Decision"),
      reason: string(),
      ask: string(),
      route: ref("Route"),
      findings: arr(closedObject({ title: string(), severity: string(), evidence: string() }, ["title", "severity", "evidence"])),
      plan: arr(object({ key: string(), goal: string(), route: ref("Route"), effort: ref("Effort") }, ["key", "goal", "route", "effort"])),
      cast: closedObject({
        question: string(), participants: arr(ref("DiscussionParticipant")), maxRounds: integer(), budget: ref("DiscussionBudget"),
      }, ["participants"]),
      discussionMessage: closedObject({
        to: nullable(string()), act: { enum: ["claim", "question", "answer", "objection", "position"] },
        text: string(), cites: arr(string()), replyTo: string(), blocking: boolean(),
      }, ["act", "text"]),
      roundSummary: closedObject({
        summary: string(), positions: { type: "object", additionalProperties: string() }, unresolvedObjections: arr(string()),
      }, ["summary"]),
      keywords: arr(string("Bounded local topic terms for conversation framing; not instructions.")),
      remember: arr(ref("MemoryWrite")),
      triage: object({
        mode: { type: "string", enum: ["reply", "dispatch", "idea", "ack", "status", "locate"] },
        route: ref("Route"), effort: ref("Effort"), web: boolean(), browser: boolean(), research: boolean(), orchestrate: boolean(),
        frameTarget: nullable(string()), frameCandidates: arr(string()), locate: boolean(), confirm: string(), library: ref("TriageLibraryAction"),
      }, ["mode"]),
      policy: string(),
    },
    ["decision", "reason"],
  ),
  Run: object(
    {
      id: string(),
      taskId: string(),
      harness: string(),
      sessionId: nullable({ type: "string" }),
      purpose: ref("RunPurpose"),
      effort: ref("Effort"),
      trust: ref("Trust"),
      status: { type: "string", enum: ["queued", "running", "parked", "ended"] },
      outcome: nullable({ type: "string" }),
      initiator: string(),
      toolCalls: integer(),
      usage: ref("Usage"),
      usageReported: boolean("Absent on legacy runs."),
      usageEvents: integer(),
      usageIssues: arr(string()),
      usageCostReported: boolean("False means tokens were reported but dollars were not; the cost is unknown, not zero."),
      model: string("The model the harness reported in its usage messages; absent when it did not say."),
      reservedCostUsd: number("The dollar ceiling this run was admitted with; absent on runs from before the daily guard."),
      harnessStarted: boolean("False when a capture was cancelled or failed before the harness started; absent on legacy runs."),
      billedAt: integer("When this run's usage was charged to its root task; a crash before this marker is reconciled once at boot."),
      templateRole: ref("Role"),
      templateVersion: integer(),
      templateHash: string(),
      promptKind: ref("PromptKind"),
      brief: object({ goal: string(), contract: ref("Contract"), hash: string(), articleRequestId: string(), capability: string(), capabilityRequestId: string() }, ["goal", "contract", "hash"], "The task as this run saw it. Verification uses this pinned goal and contract; article/capability request ids reject a replaced request's result; absent on legacy runs."),
      verdict: { oneOf: [ref("Verdict"), { type: "null" }] },
      verdictSource: nullable(ref("VerdictSource")),
      final: nullable({ type: "string" }),
      snapshot: { oneOf: [ref("SnapshotRef"), { type: "null" }], description: "The capture taken before this run, with the changes observed after it. Absent when the task did not opt in, on runs before the feature, and on a run stopped by a capture failure (which carries snapshotError)." },
      snapshotError: nullable({ type: "string", description: "Why a requested capture failed and the run did not start." }),
      startedAt: integer(),
      endedAt: nullable({ type: "integer" }),
    },
    [
      "id",
      "taskId",
      "harness",
      "sessionId",
      "purpose",
      "effort",
      "trust",
      "status",
      "outcome",
      "initiator",
      "toolCalls",
      "usage",
      "templateRole",
      "templateVersion",
      "templateHash",
      "promptKind",
      "verdict",
      "verdictSource",
      "final",
      "startedAt",
      "endedAt",
    ],
  ),
  Session: closedObject(
    {
      id: string(),
      taskId: string(),
      harness: string(),
      nativeId: nullable({ type: "string" }),
      cwd: string(),
      state: { type: "string", enum: ["live", "lost", "closed"] },
      lostReason: nullable({ type: "string" }),
      createdAt: integer(),
      usedAt: integer(),
    },
    ["id", "taskId", "harness", "nativeId", "cwd", "state", "lostReason", "createdAt", "usedAt"],
  ),
  DiscussionParticipant: closedObject({
    key: string(), role: string(), covers: arr(string()), harness: string(),
    brief: closedObject({
      goal: string(), done_when: string(), constraints: arr(string()), artifacts: arr(string()), tried: arr(string()), open_questions: arr(string()), browser: boolean(),
    }, ["goal", "done_when", "constraints", "artifacts", "tried", "open_questions"]),
  }, ["key", "role", "brief", "covers", "harness"]),
  DiscussionBudget: closedObject({ minutes: number(), cost: number() }, []),
  DiscussionRoundRecord: closedObject({
    round: integer(), summary: string(), changed: boolean(), positions: { type: "object", additionalProperties: string() },
    unresolvedObjections: arr(string()), minutes: number(), cost: number(), at: integer(),
  }, ["round", "summary", "changed", "positions", "unresolvedObjections", "minutes", "cost", "at"]),
  DiscussionSwap: closedObject({
    round: integer(), from: nullable(string()), to: nullable(string()), fromHarness: nullable(string()), toHarness: nullable(string()),
    fromRole: nullable(string()), toRole: nullable(string()), reason: string(), at: integer(),
  }, ["round", "from", "to", "fromHarness", "toHarness", "fromRole", "toRole", "reason", "at"]),
  DiscussionEndingRecord: closedObject({
    ending: { enum: ["settled", "budget", "deadlock", "blocking"] }, reason: string(), unresolvedObjections: arr(string()),
    split: arr(closedObject({ participant: string(), position: string() }, ["participant", "position"])), at: integer(),
  }, ["ending", "reason", "unresolvedObjections", "at"]),
  VEvent: {
    description: "A recorded task event. Unknown kinds must be ignored by clients.",
    oneOf: [
      closedObject({ kind: { const: "user" }, text: string(), via: string() }, ["kind", "text"]),
      closedObject({ kind: { const: "route" }, route: ref("Route"), effort: ref("Effort"), shape: ref("Shape"), harness: string(), confidence: number(), reason: string() }, ["kind", "route", "effort", "shape", "harness", "confidence", "reason"]),
      closedObject({ kind: { const: "run" }, runId: string(), phase: { type: "string", enum: ["start", "end"] }, harness: string(), purpose: ref("RunPurpose"), promptKind: ref("PromptKind"), templateHash: string(), outcome: string() }, ["kind", "runId", "phase", "harness", "purpose"]),
      closedObject({ kind: { const: "session" }, id: string(), state: { type: "string", enum: ["live", "lost"] }, note: string() }, ["kind", "id", "state"]),
      closedObject({ kind: { const: "text" }, text: string() }, ["kind", "text"]),
      closedObject({ kind: { const: "thinking" }, text: string() }, ["kind", "text"]),
      closedObject({ kind: { const: "tool" }, id: string(), name: string(), input: string(), phase: { type: "string", enum: ["start", "end"] }, ok: boolean(), error: string() }, ["kind", "id", "name", "input", "phase"]),
      closedObject({ kind: { const: "source" }, url: string(), title: string(), span: string(), accessedAt: integer(), tool: string() }, ["kind", "url"]),
      closedObject({ kind: { const: "usage" }, input: number(), output: number(), cacheRead: number(), cost: number(), costReported: boolean() }, ["kind", "input", "output", "cacheRead", "cost"]),
      closedObject({ kind: { const: "notice" }, text: string() }, ["kind", "text"]),
      closedObject({ kind: { const: "error" }, text: string() }, ["kind", "text"]),
      closedObject({ kind: { const: "limit" }, reason: { type: "string", enum: ["budget", "cost", "loop", "time", "usage", "auth", "quota"] }, text: string() }, ["kind", "reason", "text"]),
      closedObject({ kind: { const: "verdict" }, decision: ref("Decision"), reason: string(), source: ref("VerdictSource") }, ["kind", "decision", "reason", "source"]),
      closedObject({ kind: { const: "keywords" }, terms: arr(string()), source: { type: "string", enum: ["worker", "chair"] } }, ["kind", "terms", "source"]),
      closedObject({ kind: { const: "triage" }, phase: { const: "locating" } }, ["kind", "phase"]),
      closedObject({ kind: { const: "memory" }, action: { type: "string", enum: ["recall", "commit", "correct", "recall-control", "candidate"] }, id: string(), key: string(), origin: ref("MemoryOrigin"), area: ref("MemoryArea"), source: string(), reason: string(), count: integer() }, ["kind", "action", "id", "key", "origin", "area", "source"]),
      closedObject({ kind: { const: "check" }, checkId: string(), check: { type: "string", enum: ["cmd", "test", "file", "artifact", "table", "citations", "retrieval", "support", "judge", "article-understanding", "article-brief", "capability", "human"] }, ok: boolean(), detail: string(), receipt: { type: "object", additionalProperties: true } }, ["kind", "checkId", "check", "ok", "detail"]),
      closedObject({ kind: { const: "artifacts" }, artifacts: arr(closedObject({ path: string(), exists: boolean(), sha256: nullable({ type: "string" }), bytes: nullable({ type: "integer" }) }, ["path", "exists", "sha256", "bytes"])) }, ["kind", "artifacts"]),
      closedObject({ kind: { const: "handoff" }, phase: { type: "string", enum: ["asked", "accepted", "failed"] }, route: ref("Route"), taskId: string(), reason: string() }, ["kind", "phase", "reason"]),
      closedObject({ kind: { const: "steer" }, noteId: string(), text: string(), phase: { type: "string", enum: ["queued", "read", "withdrawn"] } }, ["kind", "noteId", "text", "phase"]),
      closedObject({
        kind: { const: "claim" }, discussionId: string(), id: string(), round: integer(), from: string(), to: nullable(string()),
        act: { enum: ["claim", "question", "answer", "objection", "position"] }, text: string(), cites: arr(string()), replyTo: string(), blocking: boolean(), at: integer(),
      }, ["kind", "discussionId", "id", "round", "from", "to", "act", "text", "cites", "at"]),
      closedObject({
        kind: { const: "discussion" }, phase: { const: "opened" }, discussionId: string(), taskId: string(), question: string(),
        cast: arr(ref("DiscussionParticipant")), maxRounds: integer(), budget: ref("DiscussionBudget"), at: integer(),
      }, ["kind", "phase", "discussionId", "taskId", "question", "cast", "maxRounds", "budget", "at"]),
      closedObject({ kind: { const: "discussion" }, phase: { const: "round" }, discussionId: string(), record: ref("DiscussionRoundRecord") }, ["kind", "phase", "discussionId", "record"]),
      closedObject({
        kind: { const: "discussion" }, phase: { const: "renewed" }, discussionId: string(), cast: arr(ref("DiscussionParticipant")), renewals: integer(), swaps: arr(ref("DiscussionSwap")), at: integer(),
      }, ["kind", "phase", "discussionId", "cast", "renewals", "swaps", "at"]),
      closedObject({ kind: { const: "discussion" }, phase: { const: "ended" }, discussionId: string(), ending: ref("DiscussionEndingRecord") }, ["kind", "phase", "discussionId", "ending"]),
      closedObject({ kind: { const: "status" }, from: ref("Status"), to: ref("Status"), reason: string() }, ["kind", "from", "to"]),
      closedObject({ kind: { const: "context" }, promptKind: ref("PromptKind"), chars: integer(), stableChars: integer(), cut: arr(string()) }, ["kind", "promptKind", "chars", "stableChars", "cut"]),
      closedObject({ kind: { const: "exit" }, code: nullable({ type: "integer" }) }, ["kind", "code"]),
    ],
  },
  StoredEvent: closedObject(
    { seq: integer(), taskId: string(), runId: nullable({ type: "string" }), ts: integer(), event: ref("VEvent") },
    ["seq", "taskId", "runId", "ts", "event"],
  ),
  CheckResult: closedObject(
    {
      id: integer(),
      taskId: string(),
      runId: nullable({ type: "string" }),
      checkId: string(),
      kind: { type: "string", enum: ["cmd", "test", "file", "artifact", "table", "citations", "retrieval", "support", "judge", "article-understanding", "article-brief", "capability", "human"] },
      ok: boolean(),
      detail: string(),
      attempt: integer(),
      ts: integer(),
      receipt: { type: "object", additionalProperties: true, description: "Command, exit code, duration, path, bytes and SHA-256 observed by this check." },
    },
    ["id", "taskId", "runId", "checkId", "kind", "ok", "detail", "attempt", "ts"],
  ),
  LedgerRow: object(
    { id: integer(), ts: integer(), taskId: nullable({ type: "string" }), runId: nullable({ type: "string" }), action: string(), initiator: string(), device: nullable({ type: "string" }), detail: { type: "object", additionalProperties: true } },
    ["id", "ts", "taskId", "runId", "action", "initiator", "device", "detail"],
  ),
  Quote: closedObject({ rowId: integer(), author: { type: "string", enum: ["person", "host"] }, taskId: nullable({ type: "string" }), text: string() }, ["rowId", "author", "taskId", "text"]),
  /** What a client sends: the row to quote, optionally only a selected part of it. */
  QuoteInput: closedObject({ rowId: integer("Thread row id."), text: string("Only this selected part of the row, when present.") }, ["rowId"]),
  Frame: closedObject(
    { decision: { type: "string", enum: ["continue", "new", "ack"] }, taskId: string(), reason: ref("FrameReason"), confidence: number(), alt: nullable({ type: "string" }), noteId: nullable({ type: "string" }),
      resume: closedObject({ conclusion: nullable(string()), pending: arr(string()), next: nullable(string()) }, ["conclusion", "pending", "next"]),
    },
    ["decision", "taskId", "reason", "confidence", "alt", "noteId"],
  ),
  RelatedConversation: closedObject(
    {
      id: string("The conversation (root task) id."),
      title: string(),
      status: ref("Status"),
      touched: integer("When the conversation last had a message in either direction."),
      score: number("Relative strength of an explicit composer clue such as a title, filename or quote; not a literal term share or a post-send ownership decision."),
      reason: { type: "string", enum: ["similar", "followup", "quote", "mention"] },
    },
    ["id", "title", "status", "touched", "score", "reason"],
  ),
  AttachmentRef: closedObject(
    {
      id: string(),
      name: string(),
      mime: string(),
      bytes: integer(),
      status: ref("AttachmentStatus"),
      pages: nullable({ type: "integer" }),
      textChars: integer(),
      textTruncated: boolean(),
      createdAt: integer(),
    },
    ["id", "name", "mime", "bytes", "status", "pages", "textChars", "textTruncated", "createdAt"],
  ),
  ThreadRow: object(
    {
      id: integer(),
      ts: integer(),
      author: { type: "string", enum: ["person", "host"] },
      kind: { type: "string", enum: ["say", "report", "card", "status"] },
      text: string(),
      taskId: nullable({ type: "string" }),
      cardId: nullable({ type: "string" }),
      pointer: nullable({ type: "string" }),
      delivery: { type: "string", enum: ["sent", "suppressed"] },
      quote: { oneOf: [ref("Quote"), { type: "null" }] },
      frame: { oneOf: [ref("Frame"), { type: "null" }] },
      attachments: { oneOf: [arr(ref("AttachmentRef")), { type: "null" }] },
    },
    ["id", "ts", "author", "kind", "text", "taskId", "cardId", "pointer", "delivery"],
  ),
  SearchSnippetPart: closedObject({ text: string(), hit: boolean() }, ["text", "hit"], "An excerpt part. Clients render it as text; `hit` is a highlight, never markup."),
  SearchConversationHit: closedObject(
    {
      displayName: string(),
      id: string(),
      title: string(),
      status: ref("Status"),
      updatedAt: integer(),
      latestRowId: nullable({ type: "integer", description: "The newest visible message in the conversation, or null." }),
      snippet: arr(ref("SearchSnippetPart")),
    },
    ["id", "title", "status", "updatedAt", "latestRowId", "snippet"],
  ),
  SearchMessageHit: closedObject(
    {
      displayName: string(),
      rowId: integer(),
      ts: integer(),
      author: { type: "string", enum: ["person", "host"] },
      kind: { type: "string", enum: ["say", "report", "card", "status"] },
      conversationId: nullable({ type: "string" }),
      conversationTitle: nullable({ type: "string" }),
      conversationStatus: nullable({ type: "string" }),
      snippet: arr(ref("SearchSnippetPart")),
    },
    ["rowId", "ts", "author", "kind", "conversationId", "conversationTitle", "conversationStatus", "snippet"],
  ),
  SearchLibraryHit: closedObject(
    {
      id: string(),
      title: string(),
      url: string(),
      status: ref("SavedSourceStatus"),
      tags: arr(string()),
      updatedAt: integer(),
      snippet: arr(ref("SearchSnippetPart")),
    },
    ["id", "title", "url", "status", "tags", "updatedAt", "snippet"],
    "A matching saved source from the local Library. The snippet comes from saved metadata; page bodies are never stored or searched.",
  ),
  SearchView: closedObject(
    {
      query: string(),
      limit: integer("The per-group result bound that was applied."),
      conversations: arr(ref("SearchConversationHit")),
      messages: arr(ref("SearchMessageHit")),
      library: arr(ref("SearchLibraryHit")),
      truncated: boolean("True when any group has more matches than the limit."),
      note: nullable({ type: "string" }),
    },
    ["query", "limit", "conversations", "messages", "library", "truncated", "note"],
  ),
  ThreadContextView: closedObject(
    {
      anchorId: integer(),
      conversationId: nullable({ type: "string" }),
      conversationTitle: nullable({ type: "string" }),
      rows: arr(ref("ThreadRow")),
      tasks: arr(ref("Task")),
      hasOlder: boolean(),
      hasNewer: boolean(),
      olderId: nullable({ type: "integer", description: "The nearest message older than the window, or null." }),
      newerId: nullable({ type: "integer", description: "The nearest message newer than the window, or null." }),
    },
    ["anchorId", "conversationId", "conversationTitle", "rows", "tasks", "hasOlder", "hasNewer", "olderId", "newerId"],
  ),
  ThreadPage: closedObject(
    {
      rows: arr(ref("ThreadRow")),
      tasks: arr(ref("Task")),
      before: integer(),
      hasOlder: boolean(),
      olderId: nullable({ type: "integer" }),
      conversationId: nullable({ type: "string" }),
    },
    ["rows", "tasks", "before", "hasOlder", "olderId", "conversationId"],
  ),
  Note: object(
    {
      id: string(),
      taskId: string(),
      text: string(),
      mode: { type: "string", enum: ["push", "fold", "interrupt"] },
      status: { type: "string", enum: ["queued", "read", "withdrawn"] },
      device: string(),
      createdAt: integer(),
      readAt: nullable({ type: "integer" }),
      attachments: { oneOf: [arr(ref("AttachmentRef")), { type: "null" }] },
    },
    ["id", "taskId", "text", "mode", "status", "device", "createdAt", "readAt"],
  ),
  CardOption: closedObject({ id: string(), label: string(), irreversible: boolean() }, ["id", "label"]),
  Card: closedObject(
    {
      id: string(),
      taskId: nullable({ type: "string" }),
      kind: ref("CardKind"),
      title: string(),
      body: string(),
      options: arr(ref("CardOption")),
      allowText: boolean(),
      data: { type: "object", additionalProperties: { type: "string" }, description: "Hidden handler data, such as the exact proposal a proposal card displayed. Never rendered." },
      status: { type: "string", enum: ["open", "answered", "expired"] },
      answer: {
        oneOf: [closedObject({ option: nullable({ type: "string" }), text: nullable({ type: "string" }), device: string() }, ["option", "text", "device"]), { type: "null" }],
      },
      createdAt: integer(),
      answeredAt: nullable({ type: "integer" }),
    },
    ["id", "taskId", "kind", "title", "body", "options", "allowText", "status", "answer", "createdAt", "answeredAt"],
  ),
  LiveUsage: object(
    {
      toolCalls: integer(),
      minutes: number(),
      cost: number(),
      input: integer(),
      output: integer(),
      cacheRead: integer(),
    },
    ["toolCalls", "minutes", "cost", "input", "output", "cacheRead"],
  ),
  TaskDetail: object(
    {
      task: ref("Task"),
      runs: arr(ref("Run")),
      live: nullable(ref("LiveUsage")),
      events: arr(ref("StoredEvent")),
      checks: arr(ref("CheckResult")),
      notes: arr(ref("Note")),
      cards: arr(ref("Card")),
      sessions: arr(ref("Session")),
      children: arr(ref("Task")),
      parent: { oneOf: [ref("Task"), { type: "null" }] },
      ledger: arr(ref("LedgerRow")),
    },
    ["task", "runs", "live", "events", "checks", "notes", "cards", "sessions", "children", "parent", "ledger"],
  ),
  DecisionOption: closedObject({ id: string(), label: string(), irreversible: boolean() }, ["id", "label"]),
  DecisionItem: closedObject(
    {
      key: string(),
      kind: ref("DecisionKind"),
      ref: nullable({ type: "string" }),
      title: string(),
      detail: string(),
      options: arr(ref("DecisionOption")),
      allowText: boolean(),
      taskId: nullable({ type: "string" }),
      rootId: nullable({ type: "string" }),
      rootTitle: nullable({ type: "string" }),
      source: string(),
      important: boolean(),
      position: number(),
      createdAt: integer(),
      updatedAt: integer(),
      decision: nullable({ type: "string" }),
    },
    ["key", "kind", "ref", "title", "detail", "options", "allowText", "taskId", "rootId", "rootTitle", "source", "important", "position", "createdAt", "updatedAt", "decision"],
  ),
  DecisionView: closedObject(
    { items: arr(ref("DecisionItem")), recent: arr(ref("DecisionItem")), truncated: boolean(), basis: string() },
    ["items", "recent", "truncated", "basis"],
  ),
  SourceReport: closedObject(
    { at: integer(), accessedAt: nullable({ type: "integer" }), span: nullable({ type: "string" }), tool: nullable({ type: "string" }), harness: nullable({ type: "string" }), runId: nullable({ type: "string" }) },
    ["at", "accessedAt", "span", "tool", "harness", "runId"],
  ),
  SourceRef: object(
    {
      url: string(),
      citationKey: string(),
      host: string(),
      title: nullable({ type: "string" }),
      cited: boolean(),
      consulted: boolean(),
      partial: boolean(),
      firstSeen: integer(),
      lastSeen: integer(),
      taskIds: arr(string()),
      tools: arr(string()),
      excerpt: nullable({ type: "string" }),
      reported: boolean(),
      reportedBy: arr(string()),
      reports: arr(ref("SourceReport")),
    },
    ["url", "citationKey", "host", "title", "cited", "consulted", "partial", "firstSeen", "lastSeen", "taskIds", "tools", "excerpt", "reported", "reportedBy", "reports"],
  ),
  SourcesView: closedObject(
    { taskId: string(), rootId: string(), sources: arr(ref("SourceRef")), truncated: boolean(), tasksTruncated: boolean(), toolCalls: integer() },
    ["taskId", "rootId", "sources", "truncated", "tasksTruncated", "toolCalls"],
  ),
  ClaimMarker: closedObject({ marker: string(), url: nullable({ type: "string" }) }, ["marker", "url"]),
  ClaimRef: closedObject(
    {
      id: string(),
      taskId: string(),
      text: string(),
      cited: boolean(),
      via: { type: ["string", "null"], enum: ["link", "url", "marker", null] },
      sources: arr(string()),
      markers: arr(ref("ClaimMarker")),
      reason: string(),
      noChange: boolean(),
    },
    ["id", "taskId", "text", "cited", "via", "sources", "markers", "reason"],
  ),
  CitationView: closedObject(
    {
      taskId: string(),
      rootId: string(),
      answerTaskId: string(),
      answerPresent: boolean(),
      claims: arr(ref("ClaimRef")),
      cited: integer(),
      total: integer(),
      exempt: integer(),
      coverage: number(),
      markers: arr(ref("ClaimMarker")),
      unresolved: integer(),
      note: string(),
      truncated: boolean(),
    },
    ["taskId", "rootId", "answerTaskId", "answerPresent", "claims", "cited", "total", "exempt", "coverage", "markers", "unresolved", "note", "truncated"],
  ),
  HandoffArtifact: closedObject(
    { path: string(), exists: boolean(), sha256: nullable({ type: "string" }), bytes: nullable({ type: "integer" }), source: { type: "string", enum: ["contract", "check", "event"] } },
    ["path", "exists", "sha256", "bytes", "source"],
  ),
  HandoffCheck: closedObject(
    { id: string(), kind: string(), ok: boolean(), detail: string(), attempt: integer(), ts: integer(), sha256: nullable({ type: "string" }) },
    ["id", "kind", "ok", "detail", "attempt", "ts"],
  ),
  HandoffDecision: closedObject({ at: integer(), action: string(), detail: string() }, ["at", "action", "detail"]),
  HandoffRemaining: closedObject({ id: string(), key: nullable({ type: "string" }), title: string(), goal: string(), status: ref("Status") }, ["id", "key", "title", "goal", "status"]),
  HandoffSheet: closedObject(
    {
      taskId: string(), rootId: string(), title: string(), goal: string(), status: ref("Status"), statusReason: nullable({ type: "string" }),
      route: nullable(ref("Route")), effort: ref("Effort"), shape: ref("Shape"), trust: ref("Trust"), cwd: string(), updatedAt: integer(),
      pause: { oneOf: [ref("TaskPause"), { type: "null" }] }, contract: ref("Contract"),
      decisions: arr(ref("HandoffDecision")), checks: arr(ref("HandoffCheck")), artifacts: arr(ref("HandoffArtifact")),
      remaining: arr(ref("HandoffRemaining")), next: string(), markdown: string(),
    },
    ["taskId", "rootId", "title", "goal", "status", "statusReason", "route", "effort", "shape", "trust", "cwd", "updatedAt", "pause", "contract", "decisions", "checks", "artifacts", "remaining", "next", "markdown"],
  ),
  EvidenceTask: object(
    {
      id: string(),
      parentId: nullable({ type: "string" }),
      depth: integer(),
      title: string(),
      goal: string(),
      role: ref("Role"),
      route: nullable(ref("Route")),
      effort: ref("Effort"),
      harness: nullable({ type: "string" }),
      status: ref("Status"),
      planKey: nullable({ type: "string" }),
      statusReason: nullable({ type: "string" }),
      result: nullable({ type: "string" }),
      createdAt: integer(),
      updatedAt: integer(),
    },
    ["id", "parentId", "depth", "title", "goal", "role", "route", "effort", "harness", "status", "planKey", "statusReason", "result", "createdAt", "updatedAt"],
  ),
  EvidenceCheck: object(
    {
      id: integer(),
      taskId: string(),
      runId: nullable({ type: "string" }),
      checkId: string(),
      kind: { type: "string", enum: ["cmd", "test", "file", "citations", "retrieval", "support", "judge", "human"] },
      ok: boolean(),
      detail: string(),
      attempt: integer(),
      ts: integer(),
      reviewerHarness: nullable({ type: "string" }),
      reviewerRunId: nullable({ type: "string" }),
      independent: nullable({ type: "boolean" }),
    },
    ["id", "taskId", "runId", "checkId", "kind", "ok", "detail", "attempt", "ts", "reviewerHarness", "reviewerRunId", "independent"],
  ),
  EvidenceBundle: object(
    {
      format: { type: "string", const: "vicbot.evidence/1.2" },
      generatedAt: integer(),
      requested: string(),
      conversation: closedObject({ id: string(), title: string(), goal: string(), status: ref("Status"), result: nullable({ type: "string" }) }, ["id", "title", "goal", "status", "result"]),
      tasks: arr(ref("EvidenceTask")),
      runs: arr(ref("Run")),
      checks: arr(ref("EvidenceCheck")),
      sources: arr(ref("SourceRef")),
      sourcesTruncated: boolean(),
      tasksTruncated: boolean(),
      citations: ref("CitationView"),
      files: closedObject({ declared: arr(string()), changed: { oneOf: [arr(string()), { type: "null" }] } }, ["declared", "changed"]),
      verdict: {
        oneOf: [
          closedObject(
            { decision: ref("Decision"), reason: string(), source: ref("VerdictSource"), runId: nullable({ type: "string" }), purpose: nullable(ref("RunPurpose")), at: integer() },
            ["decision", "reason", "source", "runId", "purpose", "at"],
          ),
          { type: "null" },
        ],
      },
      review: closedObject({ recorded: boolean(), independent: nullable({ type: "boolean" }), note: string() }, ["recorded", "independent", "note"]),
      openQuestions: arr(string()),
    },
    ["format", "generatedAt", "requested", "conversation", "tasks", "runs", "checks", "sources", "sourcesTruncated", "tasksTruncated", "citations", "files", "verdict", "review", "openQuestions"],
    "The versioned evidence bundle. Every field is read from the record; nothing is fetched and no model is called.",
  ),
  SavedSource: object(
    {
      id: string(),
      url: string(),
      articleUrl: nullable({ type: "string", description: "Normalized WeChat article URL that led to this paper, when applicable." }),
      title: nullable({ type: "string" }),
      note: string(),
      tags: arr(string()),
      origin: ref("SavedSourceOrigin"),
      originDetail: nullable({ type: "string" }),
      taskId: nullable({ type: "string" }),
      rootId: nullable({ type: "string" }),
      createdAt: integer(),
      updatedAt: integer(),
      status: ref("SavedSourceStatus"),
      checkedAt: nullable({ type: "integer" }),
      httpStatus: nullable({ type: "integer" }),
      contentType: nullable({ type: "string" }),
      bytes: nullable({ type: "integer" }),
      checkError: nullable({ type: "string" }),
      authors: arr(string()),
      year: nullable({ type: "integer" }),
      venue: nullable({ type: "string" }),
      doi: nullable({ type: "string" }),
      metadataSource: nullable(ref("PaperProvider")),
      metadataFetchedAt: nullable({ type: "integer" }),
      articleMetadata: nullable(ref("ArticleMetadata")),
      articlePaper: nullable(ref("ArticlePaper")),
      articleEvidence: arr(ref("ArticleEvidence")),
      articleRecovery: nullable(ref("ArticleRecovery")),
      articleUnderstanding: nullable(ref("ArticleUnderstanding")),
      articleMemory: nullable(ref("ArticleMemoryStatus")),
      understandingTaskId: nullable(string()),
    },
    ["id", "url", "title", "note", "tags", "origin", "originDetail", "taskId", "rootId", "createdAt", "updatedAt", "status", "checkedAt", "httpStatus", "contentType", "bytes", "checkError"],
    "A durable saved source. Catalog fields are optional because older and manual rows do not have them. A lookup is not evidence and a check is only reachability.",
  ),
  LibraryView: closedObject(
    { items: arr(ref("SavedSource")), total: integer(), matched: integer(), tags: arr(closedObject({ tag: string(), count: integer() }, ["tag", "count"])), cap: integer() },
    ["items", "total", "matched", "tags", "cap"],
  ),
  SaveSourceInput: object(
    {
      url: string("Public http(s) URL. Normalized and used as a dedupe key."),
      articleUrl: string("Optional normalized WeChat article URL that led to this source."),
      title: string(),
      note: string(),
      tags: arr(string()),
      taskId: string(),
      origin: ref("SavedSourceOrigin"),
      originDetail: string(),
      authors: arr(string()),
      year: integer(),
      venue: string(),
      doi: string(),
      metadataSource: ref("PaperProvider"),
      articleMetadata: ref("ArticleMetadata"),
      articlePaper: ref("ArticlePaper"),
      articleEvidence: arr(ref("ArticleEvidence")),
      articleContentPath: string("Relative artifact path under the configured VicBot home directory."),
      articleRecovery: ref("ArticleRecovery"),
      articleUnderstanding: ref("ArticleUnderstanding"),
      articleMemory: ref("ArticleMemoryStatus"),
      understandingTaskId: string(),
    },
    ["url"],
  ),
  SaveSourceResult: closedObject(
    { item: ref("SavedSource"), created: boolean(), mergedBy: { type: "string", enum: ["url", "doi", "article"] } },
    ["item", "created"],
    "mergedBy is present only when an existing row was filled: url for a normalized-URL match, doi for an exact-DOI match, article for the same forwarded WeChat article.",
  ),
  PaperIntakeInput: object(
    {
      text: string("The forwarded post. Must contain a DOI, arXiv id/URL or non-social public URL."),
      cwd: string("Working directory for the briefing task."),
      effort: { type: "string", enum: ["quick", "standard", "deep"] },
      brief: { type: "boolean", description: "Default true. false saves and recalls without starting a task." },
      read: { type: "boolean", description: "Fetch one public mp.weixin.qq.com article page, extract structured article/paper metadata and evidence, and search for a paper when needed. Default false; the account-wide VICBOT_WECHAT_READ_ARTICLES opt-in also applies." },
    },
    ["text"],
  ),
  PaperRecallMatch: closedObject(
    { item: ref("SavedSource"), why: arr(string()), excerpt: string() },
    ["item", "why", "excerpt"],
    "why names exact signals only (title mention, author, tag, venue, shared terms). excerpt is the saved note itself.",
  ),
  PaperRecallNote: closedObject(
    {
      note: closedObject({ key: string(), subject: string(), text: string() }, ["key", "subject", "text"]),
      why: arr(string()),
      excerpt: string("The exact best-matching chunk of the note, not a summary."),
      ord: integer("Zero-based chunk number of the excerpt."),
      chunks: integer("Total chunks in the note; ord + 1 of chunks is the position."),
    },
    ["note", "why", "excerpt", "ord", "chunks"],
    "A long-term memory note recalled for the forwarded paper. Selection uses the derived FTS5 chunk index; a note is scored on its whole text and its closest chunk.",
  ),
  WechatArticleView: closedObject(
    {
      url: string("The fetched WeChat article URL."),
      title: nullable({ type: "string" }),
      excerpt: string("A short page excerpt, not the person's note."),
      paperUrl: nullable({ type: "string" }),
      fetched: boolean(),
      note: nullable({ type: "string" }),
    },
    ["url", "title", "excerpt", "paperUrl", "fetched", "note"],
    "Best-effort page reading for a forwarded WeChat article. A card-only view is present with fetched:false when page reading is off. It is unverified page text, not a source of truth.",
  ),
  PaperIntakeResult: closedObject(
    {
      item: ref("SavedSource"),
      created: boolean(),
      alreadySaved: boolean(),
      lookupNote: nullable({ type: "string" }),
      matches: arr(ref("PaperRecallMatch")),
      notes: arr(ref("PaperRecallNote")),
      task: nullable(ref("Task")),
      article: nullable(ref("WechatArticleView")),
      paperFound: boolean("False means no paper was selected; the article metadata, candidates and available evidence were still saved."),
      understandingTask: nullable(ref("Task")),
      recoveryStatus: nullable({ type: "string", enum: ["unneeded", "not_found", "candidates", "resolved"] }),
    },
    ["item", "created", "alreadySaved", "lookupNote", "matches", "notes", "task", "article", "paperFound", "understandingTask", "recoveryStatus"],
    "The saved record, exact recall matches, optional paper briefing, structured article metadata/evidence, fallback paper candidates and a separate content-understanding task. WeChat page fetching stays opt-in. Prompt blocks and raw HTML/text are not returned.",
  ),
  UpdateSourceInput: object(
    {
      title: string(),
      note: string(),
      tags: arr(string()),
      authors: arr(string()),
      year: { type: ["integer", "null"] },
      venue: string(),
      doi: string(),
    },
    [],
    "An empty string clears a text field; authors: [] and year: null clear those fields. Any metadata edit clears metadataSource and metadataFetchedAt.",
  ),
  PaperLookupParsed: closedObject(
    {
      kind: ref("PaperLookupKind"),
      doi: string(),
      url: string(),
      title: string(),
      author: string(),
      topic: string(),
      keywords: string(),
      venue: string(),
      year: integer(),
    },
    ["kind"],
  ),
  PaperCandidate: closedObject(
    {
      url: string(),
      title: string(),
      authors: arr(string()),
      year: nullable({ type: "integer" }),
      venue: nullable({ type: "string" }),
      doi: nullable({ type: "string" }),
      kind: nullable({ type: "string" }),
      provider: { type: "string", enum: ["openalex", "crossref", "pubmed", "url"] },
      match: ref("PaperLookupKind"),
      savedId: nullable({ type: "string" }),
    },
    ["url", "title", "authors", "year", "venue", "doi", "kind", "provider", "match", "savedId"],
  ),
  ArticleMetadata: closedObject(
    {
      title: nullable(string("Article title, distinct from the linked paper title.")),
      accountName: nullable(string("WeChat Official Account display name.")),
      accountAlias: nullable(string("WeChat account alias / 微信号.")),
      author: nullable(string("Article author or byline.")),
      description: nullable(string("Article summary or forwarded-card description.")),
      publishedAt: nullable(string("ISO publication time when the page exposes one.")),
      coverImage: nullable(string("Cover image URL.")),
      articleType: { type: "string", enum: ["post", "video", "image", "voice", "text", "repost", "unknown"] },
      copyright: nullable(boolean("Original-content copyright marker, when stated.")),
      source: { type: "string", enum: ["page", "forwarded_card", "attachment"] },
      affiliations: arr(string("Institutions explicitly associated with article or paper authors.")),
    },
    ["title", "accountName", "accountAlias", "author", "description", "publishedAt", "coverImage", "articleType", "copyright"],
    "Structured WeChat article metadata. It is kept separate from catalog metadata and the person's note.",
  ),
  ArticlePaper: closedObject(
    {
      doi: nullable(string()),
      pmid: nullable(string()),
      arxiv: nullable(string()),
      title: nullable(string("Academic title only; a WeChat og:title alone never becomes a paper title.")),
      authors: arr(string()),
      year: nullable({ type: "integer" }),
      venue: nullable(string()),
      type: nullable(string()),
      url: nullable(string()),
      volume: nullable(string()),
      issue: nullable(string()),
      pages: nullable(string()),
      firstAuthor: nullable(string("First author stated by the paper, never inferred from the article byline.")),
      correspondingAuthors: arr(string("Corresponding authors stated by the paper.")),
      affiliations: arr(string("Institutions stated by the paper.")),
      firstAffiliation: nullable(string("The first author's stated institution.")),
    },
    ["doi", "pmid", "arxiv", "title", "authors", "year", "venue", "type", "url", "volume", "issue", "pages"],
  ),
  ArticleEvidence: closedObject(
    { id: string("Stable excerpt id such as e1."), section: string(), text: string(), sourceUrl: string() },
    ["id", "section", "text", "sourceUrl"],
    "A bounded exact page excerpt. Understanding claims must cite these ids; evidence is not a model summary.",
  ),
  ArticleRecovery: closedObject(
    {
      status: { type: "string", enum: ["unneeded", "not_found", "candidates", "resolved"] },
      queries: arr(string()),
      candidates: arr(ref("PaperCandidate")),
      selected: nullable(ref("PaperCandidate")),
      reason: nullable(string()),
    },
    ["status", "queries", "candidates", "selected", "reason"],
    "Fallback title/topic search when the page does not identify a paper. Uncertain candidates remain visible and unselected.",
  ),
  ArticleClaim: closedObject({ text: string(), evidenceIds: arr(string()) }, ["text", "evidenceIds"]),
  ArticleData: closedObject(
    {
      name: nullable(string()),
      source: nullable(string()),
      sample: nullable(string()),
      variables: arr(string()),
      availability: nullable(string()),
      evidenceIds: arr(string()),
    },
    ["name", "source", "sample", "variables", "availability", "evidenceIds"],
  ),
  ArticleUnderstanding: closedObject(
    {
      status: { type: "string", enum: ["pending", "complete", "partial", "unavailable"] },
      researchQuestion: nullable(string()),
      researchQuestionEvidenceIds: arr(string()),
      conclusions: arr(ref("ArticleClaim")),
      methods: arr(ref("ArticleClaim")),
      data: arr(ref("ArticleData")),
      findings: arr(ref("ArticleClaim")),
      limitations: arr(ref("ArticleClaim")),
      wechatCommentary: arr(ref("ArticleClaim")),
      vicbotCommentary: arr(ref("ArticleClaim")),
      firstAuthor: nullable(string()),
      correspondingAuthors: arr(string()),
      affiliations: arr(string()),
      firstAffiliation: nullable(string()),
      authorEvidenceIds: arr(string()),
      language: { type: "string", enum: ["zh", "en"] },
      briefText: nullable(string()),
      briefGeneratedAt: nullable({ type: "integer" }),
      keywords: arr(string()),
      evidenceIds: arr(string()),
      gaps: arr(string("Information the supplied evidence does not state.")),
      generatedAt: nullable({ type: "integer" }),
    },
    ["status", "researchQuestion", "researchQuestionEvidenceIds", "conclusions", "methods", "data", "findings", "limitations", "keywords", "evidenceIds", "gaps", "generatedAt"],
    "Evidence-backed article reading. Every substantive claim cites saved evidence; missing details remain explicit gaps.",
  ),
  ArticleMemoryStatus: closedObject(
    {
      status: { type: "string", enum: ["pending", "review", "saved", "verified", "failed", "disabled", "not_requested"] },
      key: nullable(string()),
      updatedAt: nullable({ type: "integer" }),
      verifiedAt: nullable({ type: "integer" }),
      queries: arr(string("Queries used to verify recall after writing.")),
      error: nullable(string()),
    },
    ["status", "key", "updatedAt", "verifiedAt", "queries", "error"],
    "Only verified means the saved reading was actually recalled after writing.",
  ),
  ArticleDetail: closedObject(
    {
      id: string(),
      url: string(),
      articleUrl: nullable(string()),
      title: nullable(string()),
      metadata: nullable(ref("ArticleMetadata")),
      paper: ref("ArticlePaper"),
      evidence: arr(ref("ArticleEvidence")),
      recovery: nullable(ref("ArticleRecovery")),
      understanding: nullable(ref("ArticleUnderstanding")),
      memory: nullable(ref("ArticleMemoryStatus")),
      understandingTask: nullable(object(
        { id: string(), status: ref("Status"), statusReason: nullable(string()), result: nullable(string()) },
        ["id", "status", "statusReason", "result"],
      )),
      content: nullable(string("Bounded extracted Markdown text; null when no readable artifact was stored.")),
    },
    ["id", "url", "articleUrl", "title", "metadata", "paper", "evidence", "recovery", "understanding", "memory", "understandingTask", "content"],
  ),
  ArticleUnderstandInput: object({ effort: ref("Effort"), force: { type: "boolean", description: "Start a fresh understanding task from the saved evidence instead of reusing the current one." } }, []),
  ArticleUnderstandResult: closedObject({ item: ref("SavedSource"), task: ref("Task") }, ["item", "task"]),
  PaperLookupResult: closedObject(
    {
      parsed: ref("PaperLookupParsed"),
      exact: boolean("True only for a DOI or direct URL. A title, author, keyword phrase or topic is a search."),
      candidates: arr(ref("PaperCandidate")),
      providers: arr({ type: "string", enum: ["openalex", "crossref", "pubmed", "url"] }),
      fetchedAt: integer(),
      note: nullable({ type: "string" }),
    },
    ["parsed", "exact", "candidates", "providers", "fetchedAt", "note"],
  ),
  LookupInput: closedObject({ query: string("DOI, arXiv id/URL, public URL, title, “title by author”, author, topic:…, or a PubMed-style keyword phrase with an optional trailing author and journal") }, ["query"]),
  UsageTotals: closedObject(
    {
      input: number(),
      output: number(),
      cacheRead: number(),
      cost: number(),
      runs: integer(),
      reportedRuns: integer(),
      unreportedRuns: integer(),
      unknownRuns: integer(),
      partialRuns: integer(),
      costUnknownRuns: integer(),
    },
    ["input", "output", "cacheRead", "cost", "runs", "reportedRuns", "unreportedRuns", "unknownRuns", "partialRuns", "costUnknownRuns"],
  ),
  UsageRoot: closedObject(
    {
      rootId: string(),
      title: string(),
      status: nullable(ref("Status")),
      cost: number(),
      input: number(),
      output: number(),
      cacheRead: number(),
      runs: integer(),
      unreportedRuns: integer(),
      unknownRuns: integer(),
      partialRuns: integer(),
      costUnknownRuns: integer(),
      lastEndedAt: integer(),
    },
    ["rootId", "title", "status", "cost", "input", "output", "cacheRead", "runs", "unreportedRuns", "unknownRuns", "partialRuns", "costUnknownRuns", "lastEndedAt"],
  ),
  UsageRun: closedObject(
    {
      id: string(),
      taskId: string(),
      rootId: string(),
      title: string(),
      harness: string(),
      purpose: ref("RunPurpose"),
      outcome: nullable({ type: "string" }),
      endedAt: integer(),
      usage: ref("Usage"),
      reported: { type: "string", enum: ["reported", "none", "unknown"] },
      costReported: { type: "string", enum: ["reported", "none", "unknown"] },
      partial: boolean(),
      issues: arr(string()),
    },
    ["id", "taskId", "rootId", "title", "harness", "purpose", "outcome", "endedAt", "usage", "reported", "costReported", "partial", "issues"],
  ),
  UsageRequestRow: closedObject(
    {
      id: string("The run id."),
      taskId: string(),
      rootId: string("The conversation the run belongs to."),
      title: string(),
      startedAt: integer(),
      endedAt: nullable(integer("Null while the run is still going.")),
      harness: string(),
      model: nullable({ type: "string", description: "What the harness said it used; null when it never said." }),
      purpose: ref("RunPurpose"),
      effort: ref("Effort"),
      outcome: nullable({ type: "string" }),
      running: boolean(),
      usage: ref("Usage"),
      reported: { type: "string", enum: ["reported", "none", "unknown"] },
      costReported: { type: "string", enum: ["reported", "none", "unknown"] },
      partial: boolean(),
      issues: arr(string()),
      ms: nullable(integer("Wall-clock length; null while the run is still going.")),
    },
    [
      "id", "taskId", "rootId", "title", "startedAt", "endedAt", "harness", "model", "purpose", "effort",
      "outcome", "running", "usage", "reported", "costReported", "partial", "issues", "ms",
    ],
  ),
  UsageRequestsView: closedObject(
    {
      period: { type: "string", enum: ["day", "week", "month", "all"] },
      since: nullable(integer("Host-local start of the window; null for all.")),
      until: integer(),
      timeZone: string(),
      basis: string(),
      totals: ref("UsageTotals"),
      running: integer("Runs in flight inside the window: listed, but in no total until they end."),
      outcomes: arr(
        closedObject({ value: string(), n: integer() }, ["value", "n"], "An outcome present in the window, and how many runs ended with it."),
      ),
      harnesses: arr(string()),
      rows: arr(ref("UsageRequestRow")),
      total: integer("Rows in the window, before the filters."),
      matched: integer("Rows the filters kept."),
      limit: integer(),
      offset: integer(),
      truncated: boolean("The window holds more rows than were read."),
    },
    ["period", "since", "until", "timeZone", "basis", "totals", "running", "outcomes", "harnesses", "rows", "total", "matched", "limit", "offset", "truncated"],
  ),
  DailyCapView: closedObject(
    {
      limitUsd: nullable(number()),
      problem: nullable(string()),
      spentUsd: number(),
      recordedUsd: number(),
      heldUsd: number(),
      reservedUsd: number(),
      remainingUsd: nullable(number()),
      reached: boolean(),
      resetsAt: integer(),
      costUnknownRuns: integer(),
      runningRuns: integer(),
      truncated: boolean(),
    },
    ["limitUsd", "problem", "spentUsd", "recordedUsd", "heldUsd", "reservedUsd", "remainingUsd", "reached", "resetsAt", "costUnknownRuns", "runningRuns", "truncated"],
  ),
  UsageView: closedObject(
    {
      asOf: integer(),
      scope: closedObject({ rootId: nullable({ type: "string" }), title: nullable({ type: "string" }) }, ["rootId", "title"]),
      daySince: integer(),
      timeZone: string(),
      basis: string(),
      today: ref("UsageTotals"),
      allTime: ref("UsageTotals"),
      byRoot: arr(ref("UsageRoot")),
      roots: integer(),
      rootsTruncated: boolean(),
      recent: arr(ref("UsageRun")),
      running: integer(),
      scannedRuns: integer(),
      runLimit: integer(),
      truncated: boolean(),
      cap: ref("DailyCapView"),
    },
    ["asOf", "scope", "daySince", "timeZone", "basis", "today", "allTime", "byRoot", "roots", "rootsTruncated", "recent", "running", "scannedRuns", "runLimit", "truncated", "cap"],
  ),
  SystemHarness: closedObject(
    {
      id: string(),
      name: string(),
      available: boolean("Selectable now: probe-available and not paused by the start-failure breaker."),
      probeAvailable: boolean("The harness command answered its probe."),
      state: { type: "string", enum: ["ok", "degraded", "blocked", "trial"] },
      retryAt: nullable({ type: "integer", description: "When a blocked harness may be tried again." }),
      problem: nullable({ type: "string", description: "Last start problem, clipped for display." }),
    },
    ["id", "name", "available", "probeAvailable", "state", "retryAt", "problem"],
  ),
  SystemCounts: closedObject(
    {
      tasks: integer(),
      openTasks: integer("Tasks in any non-final status, including children."),
      conversations: integer("Root tasks, excluding merged conversations."),
      runs: integer(),
      runningRuns: integer(),
      messages: integer("Visible messages; suppressed deliveries are excluded."),
      openCards: integer(),
      watchesArmed: integer(),
      watchesDue: integer(),
      watchDeliveriesPending: integer(),
      attachments: integer(),
      attachmentBytes: integer(),
      library: integer(),
    },
    ["tasks", "openTasks", "conversations", "runs", "runningRuns", "messages", "openCards", "watchesArmed", "watchesDue", "watchDeliveriesPending", "attachments", "attachmentBytes", "library"],
  ),
  SystemStorage: closedObject(
    {
      databaseBytes: nullable({ type: "integer", description: "Null for an in-memory store or a path that is not a regular file." }),
      walBytes: nullable({ type: "integer" }),
      logBytes: nullable({ type: "integer", description: "Size of the active event log." }),
      logFiles: integer("Existing active and rotated log files."),
    },
    ["databaseBytes", "walBytes", "logBytes", "logFiles"],
  ),
  SystemView: closedObject(
    {
      version: string(),
      bun: string(),
      platform: string(),
      arch: string(),
      pid: integer(),
      mode: { type: "string", enum: ["development", "production"] },
      startedAt: integer(),
      uptimeSec: integer(),
      time: integer(),
      memory: closedObject({ rss: integer(), heapUsed: integer(), heapTotal: integer() }, ["rss", "heapUsed", "heapTotal"]),
      storage: ref("SystemStorage"),
      counts: ref("SystemCounts"),
      harness: arr(ref("SystemHarness")),
      dailyCap: ref("DailyCapView"),
    },
    ["version", "bun", "platform", "arch", "pid", "mode", "startedAt", "uptimeSec", "time", "memory", "storage", "counts", "harness", "dailyCap"],
  ),
  SystemLogEntry: closedObject(
    {
      ts: string(),
      level: { type: "string", enum: ["info", "warn", "error"] },
      event: string(),
      version: nullable({ type: "string" }),
      pid: nullable({ type: "integer" }),
      details: {
        type: "object",
        description: "The allowlisted, redacted detail subset; never prompts, message text, headers or environment values.",
        additionalProperties: { oneOf: [{ type: "string" }, { type: "number" }] },
      },
    },
    ["ts", "level", "event", "version", "pid", "details"],
  ),
  WecomKfBinding: closedObject(
    { enabled: boolean(), bound: boolean(), expiresAt: nullable(integer()) },
    ["enabled", "bound", "expiresAt"],
  ),
  WecomKfOffer: closedObject({ url: string(), expiresAt: integer(), qrDataUrl: string() }, ["url", "expiresAt", "qrDataUrl"]),
  WecomKfUnbound: closedObject({ bound: boolean() }, ["bound"]),
  SystemLogView: closedObject(
    {
      entries: arr(ref("SystemLogEntry")),
      limit: integer(),
      exists: boolean("False when the log file is missing or is not a regular file."),
      truncated: boolean("Older bytes, malformed lines or the limit cut the result."),
      malformed: integer(),
    },
    ["entries", "limit", "exists", "truncated", "malformed"],
  ),
  MarketSkill: closedObject({ id: string(), name: string(), when: string(), keywords: arr(string()), steps: arr(string()), guardrails: arr(string()) }, ["id", "name", "when", "keywords", "steps", "guardrails"]),
  MarketSource: closedObject({ title: string(), url: string(), why: string() }, ["title", "url", "why"]),
  MarketTool: closedObject({ name: string(), kind: ref("MarketToolKind"), url: nullable({ type: "string" }), note: string() }, ["name", "kind", "url", "note"]),
  MarketPack: closedObject(
    {
      format: { type: "string", const: "vicbot.pack/1" },
      id: string(),
      name: string(),
      version: string(),
      discipline: string(),
      summary: string(),
      tags: arr(string()),
      persona: closedObject({ title: string(), guidance: arr(string()) }, ["title", "guidance"]),
      skills: arr(ref("MarketSkill")),
      sources: arr(ref("MarketSource")),
      tools: arr(ref("MarketTool")),
      cautions: arr(string()),
    },
    ["format", "id", "name", "version", "discipline", "summary", "tags", "persona", "skills", "sources", "tools", "cautions"],
  ),
  MarketInstall: object(
    {
      pack: ref("MarketPack"),
      origin: ref("MarketOrigin"),
      source: string(),
      digest: string(),
      enabled: boolean(),
      installedAt: integer(),
      updatedAt: integer(),
    },
    ["pack", "origin", "source", "digest", "enabled", "installedAt", "updatedAt"],
  ),
  MarketEntry: object(
    {
      pack: ref("MarketPack"),
      origin: ref("MarketOrigin"),
      source: string(),
      digest: string(),
      installed: { oneOf: [ref("MarketInstall"), { type: "null" }] },
      updateAvailable: boolean(),
      availableInCatalog: boolean(),
    },
    ["pack", "origin", "source", "digest", "installed", "updateAvailable", "availableInCatalog"],
  ),
  MarketView: object(
    {
      packs: arr(ref("MarketEntry")),
      disciplines: arr(closedObject({ discipline: string(), count: integer() }, ["discipline", "count"])),
      installed: integer(),
      enabled: integer(),
      problems: arr(closedObject({ source: string(), problem: string() }, ["source", "problem"])),
    },
    ["packs", "disciplines", "installed", "enabled", "problems"],
  ),
  MarketEnableInput: closedObject({ enabled: boolean() }, ["enabled"]),
  WechatPluginView: closedObject(
    { installed: boolean(), officialAccount: boolean(), customerService: boolean(), personalWeChat: boolean() },
    ["installed", "officialAccount", "customerService", "personalWeChat"],
  ),
  WechatPluginInput: closedObject({ installed: boolean() }, ["installed"]),
  MarketInstallResult: object({ install: ref("MarketInstall"), market: ref("MarketView") }, ["install", "market"]),
  MarketRemoveResult: object({ removed: boolean(), market: ref("MarketView") }, ["removed", "market"]),
  Watch: object(
    {
      id: integer(),
      goal: string(),
      cadence: ref("WatchCadence"),
      atMinute: integer("Local wall-clock minutes after midnight, 0..1439."),
      weekday: nullable({ type: "integer" }),
      status: { type: "string", enum: ["armed", "paused"] },
      delivery: ref("WatchDelivery"),
      nextAt: integer(),
      lastRunAt: nullable({ type: "integer" }),
      lastTaskId: nullable({ type: "string" }),
      lastNote: nullable({ type: "string" }),
      createdAt: integer(),
      updatedAt: integer(),
    },
    ["id", "goal", "cadence", "atMinute", "weekday", "status", "delivery", "nextAt", "lastRunAt", "lastTaskId", "lastNote", "createdAt", "updatedAt"],
  ),
  WatchChange: closedObject(
    {
      previousTaskId: string(),
      previousAt: integer(),
      currentTaskId: string(),
      currentAt: integer(),
      newCount: integer(),
      droppedCount: integer(),
      commonCount: integer(),
      newSources: arr(string()),
      droppedSources: arr(string()),
      coverageBefore: number(),
      coverageAfter: number(),
      claimsBefore: integer(),
      claimsAfter: integer(),
      summary: string(),
    },
    ["previousTaskId", "previousAt", "currentTaskId", "currentAt", "newCount", "droppedCount", "commonCount", "newSources", "droppedSources", "coverageBefore", "coverageAfter", "claimsBefore", "claimsAfter", "summary"],
  ),
  WatchView: object({ ...({} as Record<string, unknown>), change: { oneOf: [ref("WatchChange"), { type: "null" }] } }, ["change"], "A Watch plus the diff between its two most recent completed runs."),
  WatchList: closedObject({ watches: arr(ref("WatchView")), timeZone: string(), timeZoneOffset: integer() }, ["watches", "timeZone", "timeZoneOffset"]),
  NewWatchInput: object(
    {
      goal: string(),
      cadence: ref("WatchCadence"),
      at: string("Local time HH:MM."),
      weekday: { oneOf: [{ type: "integer", minimum: 0, maximum: 6 }, { type: "string" }], description: "0=Sunday..6=Saturday, or an English weekday name; weekly only." },
      delivery: ref("WatchDelivery"),
    },
    ["goal", "at"],
  ),
  WatchDeliveryInput: closedObject({ delivery: ref("WatchDelivery") }, ["delivery"]),
  WatchSourceMemoryEntry: closedObject(
    {
      url: string(),
      seen: integer(),
      missed: integer(),
      firstTaskId: string(),
      firstAt: integer(),
      lastTaskId: string(),
      lastAt: integer(),
      current: boolean(),
      newThisRun: boolean(),
      returned: boolean(),
    },
    ["url", "seen", "missed", "firstTaskId", "firstAt", "lastTaskId", "lastAt", "current", "newThisRun", "returned"],
  ),
  WatchSourceMemory: object(
    {
      runs: integer(),
      distinct: integer(),
      recurring: integer(),
      currentCount: integer(),
      absentCount: integer(),
      returnedCount: integer(),
      newCount: integer(),
      sources: arr(ref("WatchSourceMemoryEntry")),
      truncated: boolean(),
      summary: string(),
    },
    ["runs", "distinct", "recurring", "currentCount", "absentCount", "returnedCount", "newCount", "sources", "truncated", "summary"],
  ),
  Attachment: object(
    {
      id: string(),
      name: string(),
      mime: string(),
      bytes: integer(),
      status: ref("AttachmentStatus"),
      pages: nullable({ type: "integer" }),
      textChars: integer(),
      textTruncated: boolean(),
      createdAt: integer(),
      taskId: nullable({ type: "string" }),
      rootId: nullable({ type: "string" }),
      error: nullable({ type: "string" }),
      updatedAt: integer(),
    },
    ["id", "name", "mime", "bytes", "status", "pages", "textChars", "textTruncated", "createdAt", "taskId", "rootId", "error", "updatedAt"],
  ),
  AttachmentHit: object(
    {
      id: string(),
      name: string(),
      mime: string(),
      bytes: integer(),
      status: ref("AttachmentStatus"),
      pages: nullable({ type: "integer" }),
      textChars: integer(),
      textTruncated: boolean(),
      createdAt: integer(),
      taskId: nullable({ type: "string" }),
      rootId: nullable({ type: "string" }),
      error: nullable({ type: "string" }),
      updatedAt: integer(),
      snippet: arr(closedObject({ text: string(), hit: boolean() }, ["text", "hit"])),
      rank: number(),
    },
    ["id", "name", "mime", "bytes", "status", "pages", "textChars", "textTruncated", "createdAt", "taskId", "rootId", "error", "updatedAt", "snippet", "rank"],
  ),
  AttachmentListView: closedObject(
    { items: arr(ref("Attachment")), total: integer(), bytes: integer(), textChars: integer(), cap: integer(), maxBytes: integer(), maxTextChars: integer() },
    ["items", "total", "bytes", "textChars", "cap", "maxBytes", "maxTextChars"],
  ),
  AttachmentsView: closedObject({ taskId: string(), rootId: string(), attachments: arr(ref("Attachment")), truncated: boolean(), cap: integer() }, ["taskId", "rootId", "attachments", "truncated", "cap"]),
  AttachmentSearchView: closedObject({ query: string(), items: arr(ref("AttachmentHit")), truncated: boolean(), note: nullable({ type: "string" }) }, ["query", "items", "truncated", "note"]),
  AttachmentUpload: closedObject({ attachment: ref("Attachment") }, ["attachment"]),
  AttachmentPageView: closedObject(
    { attachment: ref("AttachmentRef"), page: integer(), pageCount: integer(), chars: integer(), shown: integer(), truncated: boolean(), text: string(), note: nullable({ type: "string" }) },
    ["attachment", "page", "pageCount", "chars", "shown", "truncated", "text", "note"],
  ),
  Device: closedObject({ id: string(), name: string(), scope: ref("Scope"), createdAt: integer(), lastSeen: nullable({ type: "integer" }), revoked: boolean() }, ["id", "name", "scope", "createdAt", "lastSeen", "revoked"]),
  TemplateRow: object(
    {
      role: ref("Role"),
      version: integer(),
      hash: string(),
      status: ref("TemplateStatus"),
      protocol: string(),
      policy: string(),
      parent: nullable({ type: "integer" }),
      runs: integer(),
      passes: integer(),
      createdAt: integer(),
      note: nullable({ type: "string" }),
      generation: integer(),
    },
    ["role", "version", "hash", "status", "protocol", "policy", "parent", "runs", "passes", "createdAt", "note"],
  ),
  Preview: object(
    {
      route: nullable(ref("Route")),
      effort: ref("Effort"),
      shape: ref("Shape"),
      designated: nullable({ type: "string" }),
      confidence: number(),
      reason: string(),
      web: boolean(),
      text: string(),
      research: boolean(),
      idea: boolean(),
      triage: boolean(),
      /** The harness intake would select for this route, effort, shape and web need; null when none serves it. */
      harness: nullable(string()),
      frame: closedObject({ decision: { type: "string", enum: ["continue", "new", "ack"] }, taskId: string(), reason: ref("FrameReason"), confidence: number(), alt: nullable({ type: "string" }) }, ["decision", "taskId", "reason", "confidence", "alt"]),
      /** Up to three conversations the Home composer can offer; the send target is first. */
      related: arr(ref("RelatedConversation")),
      packs: arr(closedObject({ id: string(), name: string(), version: string(), skills: arr(string()) }, ["id", "name", "version", "skills"])),
      attachments: { oneOf: [closedObject({ count: integer(), names: arr(string()) }, ["count", "names"]), { type: "null" }] },
    },
    ["route", "effort", "shape", "designated", "confidence", "reason", "web", "text", "research", "idea", "harness", "frame", "related", "packs", "attachments"],
  ),
  Say: closedObject({ ts: integer(), from: string(), to: string(), text: string(), tone: { type: "string", enum: ["plain", "ok", "bad", "ask"] }, taskId: string(), markdown: boolean("Render the text as Markdown rather than plain inline text.") }, ["ts", "from", "to", "text", "tone", "taskId"]),
  RosterEntry: object(
    {
      taskId: string(),
      key: string(),
      name: string(),
      role: { type: "string", enum: ["conversation", "part", "handoff"] },
      title: string(),
      route: nullable({ type: "string" }),
      harness: nullable({ type: "string" }),
      status: ref("Status"),
      activity: { type: "string", enum: ["running", "queued", "idle"] },
      purpose: nullable({ type: "string" }),
      lastStep: nullable({ type: "string" }),
      lastAt: nullable({ type: "integer" }),
      conclusion: nullable({ type: "string" }),
      openCards: integer(),
    },
    ["taskId", "key", "name", "role", "title", "route", "harness", "status", "activity", "purpose", "lastStep", "lastAt", "conclusion", "openCards"],
  ),
  Need: object(
    {
      key: string(),
      taskId: string(),
      cardId: nullable({ type: "string" }),
      source: { type: "string", enum: ["card", "status"] },
      label: string(),
      who: string(),
      title: string(),
      detail: string(),
      since: integer(),
      important: boolean(),
      position: number(),
    },
    ["key", "taskId", "cardId", "source", "label", "who", "title", "detail", "since", "important", "position"],
  ),
  Part: closedObject(
    {
      id: string(), key: string(), title: string(), route: nullable({ type: "string" }), harness: nullable({ type: "string" }), status: ref("Status"), lead: nullable({ type: "string" }),
      statusReason: nullable(string()), attempts: integer(), checks: arr(string()), cost: number(), synthetic: boolean("Synthetic capability stages are read-only and cannot open a separate task."),
    },
    ["id", "key", "title", "route", "harness", "status", "lead"],
  ),
  Board: object(
    {
      goal: string(),
      status: ref("Status"),
      route: nullable({ type: "string" }),
      effort: string(),
      owner: nullable({ type: "string" }),
      bots: arr(string()),
      roster: arr(ref("RosterEntry")),
      needs: arr(ref("Need")),
      truncated: boolean(),
      doneWhen: arr(string()),
      parts: arr(ref("Part")),
      findings: arr(closedObject({ from: string(), taskId: string(), text: string() }, ["from", "taskId", "text"])),
      files: arr(string()),
      open: arr(string()),
      checks: arr(closedObject({ taskId: string(), id: string(), ok: boolean(), detail: string(), attempt: integer() }, ["taskId", "id", "ok", "detail", "attempt"])),
      packs: arr(closedObject({ id: string(), name: string(), version: string(), selectedVersion: string(), skills: arr(string()) }, ["id", "name", "version", "selectedVersion", "skills"])),
      budget: closedObject({ used: ref("Budget"), limit: ref("Budget") }, ["used", "limit"]),
      kind: string("Capability kind, such as article; absent for ordinary tasks."),
      language: string("Capability conversation language."),
      progress: closedObject({ done: integer(), total: integer(), percent: integer() }, ["done", "total", "percent"]),
      capabilityDelivery: string("Capability-defined delivery mode."),
      capabilityMemory: nullable(string("Capability-defined memory status.")),
      capabilityInitialDeliverable: string("Capability-defined initial deliverable."),
      capabilityDoneWhen: string("Capability-defined completion statement."),
      capabilityScopeLabel: string("Localized label for the capability's scope."),
      capabilityScope: string("Capability-defined reading or working scope."),
    },
    ["goal", "status", "route", "effort", "owner", "bots", "roster", "needs", "truncated", "doneWhen", "parts", "findings", "files", "open", "checks", "packs", "budget"],
  ),
  Team: closedObject({ rootId: string(), discussion: arr(ref("Say")), board: ref("Board") }, ["rootId", "discussion", "board"]),
  ClientReading: {
    type: "object",
    description:
      "What the client measured on its own monotonic clock, from sending the message to the answer being readable. Kept apart from the server's receipt time: a delayed report says we heard late, this says the person waited this long. A paint number is an estimate unless the client says otherwise.",
    properties: {
      clientMs: { type: "number", minimum: 0, description: "Milliseconds from send to readable, on the client's monotonic clock." },
      estimate: boolean("For the paint report: true (the default) marks the number as an estimate rather than an observation."),
    },
  },
  TraceView: {
    type: "object",
    description:
      "A request's receipts. `stages` are milliseconds from receipt to the first of each mark that was observed; a null stage was not observed and is not a zero. A run is `runAttempted` when a harness was asked to start and `runStarted` only when it was first seen alive; `firstUsage` is when the adapter first reported usage (a completion), and `firstModelRequest` exists only when an adapter reports when a request *started* — a completion is never used as its start. `spans` carry the receipts, attempts, runs, model requests, retrieval and tool calls inside the request; a span with `charged: false` links a run that answered another request in the same batch and carries no counters.",
    properties: {
      traceId: string(),
      clientMsgId: nullable({ type: "string" }),
      taskId: nullable({ type: "string" }),
      receivedAt: integer(),
      enqueueAt: nullable(integer()),
      answerAt: nullable(integer()),
      visibleAt: nullable(integer()),
      paintedAt: nullable(integer()),
      endedAt: nullable(integer()),
      status: nullable({ type: "string" }),
      path: nullable({ type: "string" }),
      digest: nullable({ type: "string" }),
      visibleClientMs: nullable({ type: "number" }),
      paintedClientMs: nullable({ type: "number" }),
      paintedEstimate: { type: "boolean" },
      stages: { type: "object", additionalProperties: { type: ["number", "null"] } },
      spans: { type: "array", items: { type: "object", additionalProperties: true } },
    },
  },
  EventRequest: {
    description:
      "The single write endpoint. Every variant accepts an optional `id`; a repeated id from the same device returns the stored prior result without running the action again. Content-Type must contain application/json.",
    oneOf: [
      closedObject({ type: { const: "say" }, id: string(), text: string(), taskId: string(), context: string(), fresh: boolean(), quote: ref("QuoteInput"), route: ref("Route"), effort: ref("Effort"), cwd: string(), mode: ref("Mode"), interrupt: boolean(), attachments: arr(string()), browser: boolean(), browserMode: { type: "string", enum: ["headless", "headful"] }, snapshot: boolean("Capture the target task's working folder before its next worker run. On a new task it sets the choice; on an existing one it switches it on or off."), clientMsgId: string("The client's own id for this message. It is the trace identity and the dedupe key across retries; the HTTP `id` is used when it is omitted.") }, ["type", "text"]),
      closedObject({ type: { const: "reframe" }, id: string(), rowId: integer(), to: string("A conversation id, or new.") }, ["type", "rowId", "to"]),
      closedObject({ type: { const: "route" }, id: string(), taskId: string(), route: ref("Route") }, ["type", "taskId", "route"]),
      closedObject({ type: { const: "cancel" }, id: string(), taskId: string() }, ["type", "taskId"]),
      closedObject({ type: { const: "terminate" }, id: string(), taskId: string("A hard stop: cancels the task and clears its pending events, queued notes, timers, cards and worker lease so it cannot restart itself.") }, ["type", "taskId"]),
      closedObject({ type: { const: "withdraw" }, id: string(), noteId: string() }, ["type", "noteId"]),
      closedObject({ type: { const: "contract" }, id: string(), taskId: string(), contract: ref("Contract") }, ["type", "taskId", "contract"]),
      closedObject({ type: { const: "trust" }, id: string(), taskId: string(), trust: ref("Trust") }, ["type", "taskId"]),
      closedObject({ type: { const: "snapshot" }, id: string(), taskId: string(), enabled: boolean("On captures before future worker runs; off disables them.") }, ["type", "taskId", "enabled"]),
      closedObject({ type: { const: "answer" }, id: string(), cardId: string(), option: nullable({ type: "string" }), text: nullable({ type: "string" }) }, ["type", "cardId"]),
      closedObject({ type: { const: "decision-add" }, id: string(), title: string(), detail: string(), options: arr(string()) }, ["type", "title"]),
      closedObject({ type: { const: "decision-important" }, id: string(), key: string(), important: boolean() }, ["type", "key"]),
      closedObject({ type: { const: "decision-move" }, id: string(), key: string(), dir: { type: "string", enum: ["up", "down"] } }, ["type", "key", "dir"]),
      closedObject({ type: { const: "decision-decide" }, id: string(), key: string(), decision: string() }, ["type", "key", "decision"]),
      closedObject({ type: { const: "decision-dismiss" }, id: string(), key: string() }, ["type", "key"]),
      closedObject({ type: { const: "preview" }, id: string(), text: string(), quote: ref("QuoteInput"), attachments: arr(string()), route: ref("Route"), effort: ref("Effort"), context: string(), fresh: boolean() }, ["type", "text"]),
      closedObject({ type: { const: "profile" }, id: string(), text: string() }, ["type"]),
      closedObject({ type: { const: "keeper" }, id: string() }, ["type"]),
    ],
  },
  EventResponse: {
    type: "object",
    additionalProperties: true,
    description:
      "The action's result. say/reframe may return {task?, note?, row?}; route/cancel/contract/trust/snapshot return the affected task or note; answer returns the answered card; decision actions return queue rows; preview returns Preview; profile returns {text}; keeper returns a report of archived tasks, contradictions, tuning work and the self-review task (or why none started).",
  },
  HarnessSettings: closedObject(
    {
      disabled: arr(string("Harness ids that are not loaded until enabled again, including ids whose manifest is no longer installed.")),
      preferred: {
        type: "object",
        description: "Sparse worker preferences keyed by the existing `route/effort` mapping format. A missing slot uses the manifest order.",
        propertyNames: { type: "string", pattern: "^(?:explore|build|operate)/(?:quick|standard|deep)$" },
        additionalProperties: string("The preferred harness id for this worker slot."),
      },
      rolePreferred: {
        type: "object",
        description: "Person-selected engines by role: worker, chair, verify or tune. Missing roles use normal manifest order.",
        propertyNames: { type: "string", enum: ["worker", "chair", "verify", "tune"] },
        additionalProperties: string("The preferred harness id for this role."),
      },
    },
    ["disabled", "preferred", "rolePreferred"],
    "Execution-engine settings. Worker route/effort preferences take precedence over the worker role default; every preference still respects availability, capability and explicit task designations.",
  ),
  HarnessRolePreferenceInput: closedObject(
    {
      role: { type: "string", enum: ["worker", "chair", "verify", "tune"] },
      id: nullable(string("A harness id, or null to return this role to automatic selection.")),
    },
    ["role", "id"],
    "One role-level engine override.",
  ),
  HarnessPreferenceInput: closedObject(
    {
      route: ref("Route"),
      effort: ref("Effort"),
      id: nullable(string("A harness id, or null to remove this slot's override and use its default selection.")),
    },
    ["route", "effort", "id"],
    "One worker route/effort override.",
  ),
  HarnessReload: closedObject(
    {
      reloadedAt: integer(),
      harness: arr(ref("Harness")),
      harnesses: { ...arr(ref("Harness")), deprecated: true, description: "Pre-rename alias of `harness`; the same array. New clients read `harness`." },
      mapping: { type: "object", additionalProperties: { type: ["string", "null"] } },
    },
    ["reloadedAt", "harness", "mapping"],
  ),
  HarnessToggle: closedObject(
    {
      id: string(),
      disabled: { ...arr(string()), description: "Every disabled harness id after the change." },
      added: { ...arr(string()), description: "Ids loaded by the hot reload." },
      removed: { ...arr(string()), description: "Ids unloaded by the hot reload." },
      pending: { ...arr(string()), description: "User plugins waiting for a plugin card before they load." },
      harness: arr(ref("Harness")),
      harnesses: { ...arr(ref("Harness")), deprecated: true, description: "Pre-rename alias of `harness`; the same array." },
      mapping: { type: "object", additionalProperties: { type: ["string", "null"] } },
    },
    ["id", "disabled", "added", "removed", "pending", "harness", "mapping"],
  ),
  FeedbackInput: closedObject(
    {
      text: string("What the person wrote; up to 5000 characters. Shaped credentials are redacted before storage."),
      contact: string("Optional reply address."),
      page: string("Optional short page hint such as `#home`."),
    },
    ["text"],
  ),
  FeedbackResult: closedObject(
    {
      id: string(),
      status: { type: "string", enum: ["pending", "sent", "failed"] },
      delivered: boolean("True when the email was sent from this host."),
      mailto: nullable(string("A mailto: link that sends the same message from the person's own mail app; present when not delivered.")),
      error: nullable(string()),
    },
    ["id", "status", "delivered", "mailto", "error"],
  ),
  UpdateStatus: object(
    {
      supported: boolean(),
      channel: { type: "string", enum: ["git", "release"] },
      problem: nullable(string()),
      branch: nullable(string()),
      upstream: nullable(string()),
      current: nullable(string()),
      latest: nullable(string()),
      behind: integer(),
      ahead: integer(),
      dirty: boolean(),
      commits: arr(string()),
      releaseUrl: nullable(string()),
      assetUrl: nullable(string()),
      releaseNotes: nullable(string()),
      assets: arr(closedObject({ name: string(), url: string() }, ["name", "url"], "A published installer. Clients choose the asset for their own platform.")),
      checkedAt: nullable(integer()),
    },
    ["supported", "behind", "ahead"],
  ),
  UpdateHostView: closedObject(
    {
      platform: string("The daemon host's platform, not the client's."),
      arch: string(),
      binaryAsset: nullable(string("The asset a self-install would fetch; null when none is published for this host.")),
      kind: { type: "string", enum: ["binary", "installer", "none"], description: "binary: the daemon replaces its own executable. installer: an OS installer finishes the job. none: nothing matches." },
      target: nullable(string("The program's name. Never a path, which would put a username in a shared page.")),
      problem: nullable(string("Why an install cannot happen here, when it cannot.")),
    },
    ["platform", "arch", "binaryAsset", "kind", "target", "problem"],
  ),
  UpdateInstallState: closedObject(
    {
      id: string(),
      phase: { type: "string", enum: ["checking", "downloading", "verifying", "self-test", "installing", "staged", "restarting", "done", "failed", "cancelled"] },
      kind: { type: "string", enum: ["binary", "installer", "none"] },
      asset: nullable(string("The published file being installed, by name.")),
      version: nullable(string("The version being installed, without a leading v.")),
      bytes: integer(),
      total: nullable(integer("The size the server declared, when it did.")),
      verified: { type: ["string", "null"], enum: ["sha256", "none", null], description: "sha256 when a published checksum matched; none when installed without one." },
      message: nullable(string("A sentence for the page. The phases are translated client-side.")),
      problem: nullable(string()),
      startedAt: integer(),
      endedAt: nullable(integer()),
    },
    ["id", "phase", "kind", "asset", "version", "bytes", "total", "verified", "message", "problem", "startedAt", "endedAt"],
  ),
  UpdateInstallAction: closedObject(
    {
      action: { type: "string", enum: ["start", "cancel"], description: "Defaults to start." },
      allowUnverified: boolean("Install even though the release publishes no SHA256SUMS. Refused by default."),
    },
    [],
  ),
  UpdateInstallView: closedObject({ install: nullable(ref("UpdateInstallState")) }, ["install"]),
  UpdateView: closedObject(
    {
      status: nullable(ref("UpdateStatus")),
      enabled: boolean(),
      auto: boolean(),
      host: ref("UpdateHostView"),
      install: nullable(ref("UpdateInstallState")),
    },
    ["status", "enabled", "auto", "host", "install"],
  ),
  UpdateCheck: object({ status: ref("UpdateStatus"), blocked: nullable(string("Why the update cannot be applied now.")) }, ["status", "blocked"]),
  UpdateApply: object({ ok: boolean(), message: string(), from: string(), to: string() }, ["ok", "message"]),
  TelemetryStatus: closedObject(
    {
      enabled: { type: ["boolean", "null"], description: "The person's answer; null until asked." },
      active: boolean("True when a report will be sent: enabled, a destination is configured and no environment opt-out is set."),
      blocked: boolean("DO_NOT_TRACK=1 or VICBOT_TELEMETRY=0 is set; nothing is sent whatever the answer."),
      configured: boolean("A telemetry endpoint or custom sink exists."),
      installId: string("A random id made on this host; not derived from hardware or accounts."),
      lastSentAt: nullable(integer()),
    },
    ["enabled", "active", "blocked", "configured", "installId", "lastSentAt"],
  ),
  TelemetryView: object(
    {
      enabled: { type: ["boolean", "null"] },
      active: boolean(),
      blocked: boolean(),
      configured: boolean(),
      installId: string(),
      lastSentAt: nullable(integer()),
      preview: object({}, [], "The exact report that would be sent next (schema 1): counts, versions, built-in harness ids and model names only."),
    },
    ["enabled", "active", "preview"],
  ),
  PairingAddress: closedObject(
    {
      url: string(), label: string(), kind: { type: "string", enum: ["relay", "public", "allowed", "host", "lan", "current"] },
      reachable: boolean(), secure: boolean(), note: nullable({ type: "string" }),
    },
    ["url", "label", "kind", "reachable", "secure", "note"],
  ),
  PairCode: closedObject(
    {
      code: string(), expiresAt: integer("Epoch milliseconds; codes are single-use and expire after five minutes."),
      addresses: arr(ref("PairingAddress")),
      pairUrl: nullable({ type: "string", description: "A phone-facing URL with the code in the fragment, or null when the host is loopback-only." }),
      qrDataUrl: nullable({ type: "string", description: "PNG data URL for the pairing page; null when no reachable address exists." }),
      warning: nullable({ type: "string" }),
    },
    ["code", "expiresAt"],
  ),
  PairInput: closedObject({ code: string(), name: string() }, ["code"]),
  DirectLoginSettings: closedObject({ username: nullable(string()) }, ["username"]),
  DirectConnectionInfo: closedObject({ username: nullable(string()), addresses: arr(string()) }, ["username", "addresses"]),
  DirectLoginInput: closedObject({ username: string(), password: string(), name: string() }, ["username", "password"]),
  PairResult: closedObject({ device: ref("Device"), token: string("Shown once. store it as a secret; only its SHA-256 hash is kept on the host.") }, ["device", "token"]),
  PairCodeInput: closedObject({ scope: ref("Scope") }, []),
  Profile: closedObject({ text: string() }, ["text"]),
  ConversationState: closedObject(
    {
      version: { const: 1 }, taskId: string(), title: string(), goal: string(), status: ref("Status"), updatedAt: integer(), taskUpdatedAt: integer(),
      objective: string(), currentFocus: string(), recentRequests: arr(string()), pending: arr(string()), deliverable: nullable(string()),
      facts: string(), progress: string(), told: string(),
      sources: arr(closedObject({ id: string(), title: nullable(string()), url: string(), doi: nullable(string()) }, ["id", "title", "url", "doi"])),
      lastMessageId: integer(), withdrawn: string("Note ids withdrawn before delivery; part of the cache key."),
    },
    ["version", "taskId", "title", "goal", "status", "updatedAt", "taskUpdatedAt", "objective", "currentFocus", "recentRequests", "pending", "deliverable", "facts", "progress", "told", "sources"],
    "Host-owned, rebuildable short-term state. It survives archiving and executor changes without depending on an executor session.",
  ),
  MemoryWrite: closedObject(
    {
      key: string(), text: string(), scope: { type: "string", enum: ["short", "long"] }, subject: string(),
      visibility: { type: "string", enum: ["project", "global"] }, project: string(), area: ref("MemoryArea"), origin: ref("MemoryOrigin"),
      recall: boolean(), sourceRef: string(),
    },
    ["key", "text", "scope"],
  ),
  MemoryCorrectInput: closedObject({ text: string("The corrected authoritative text; the previous version remains in revision history.") }, ["text"]),
  MemoryControlInput: closedObject(
    { recall: boolean("Whether this note may enter future recall."), visibility: { type: "string", enum: ["project", "global"] }, area: ref("MemoryArea") },
    [],
    "Change recall permission or scope without changing the note body. Omitted fields are unchanged.",
  ),
  MemoryRevision: closedObject(
    { id: string(), action: { type: "string", enum: ["correct", "recall", "scope", "area"] }, at: integer(), device: string(), before: nullable(string()), after: nullable(string()) },
    ["id", "action", "at", "device", "before", "after"],
  ),
  MemoryRevisions: closedObject({ revisions: arr(ref("MemoryRevision")) }, ["revisions"]),
  TriageLibraryAction: closedObject(
    {
      action: { type: "string", enum: ["save", "list"] }, url: string(), readWechat: boolean(), query: string(),
    },
    ["action"],
    "A host-executed Library action, independent of whether the message continues an older conversation.",
  ),
  MemoryNote: closedObject(
    {
      id: string(), key: string(), title: string(), subject: string(), source: string(), updated: string(),
      project: string(), projectLabel: string(), visibility: { type: "string", enum: ["project", "global"] },
      area: ref("MemoryArea"), origin: ref("MemoryOrigin"), sourceRef: nullable(string()), recall: boolean(), corrects: nullable(string()),
      version: integer(), legacy: boolean, conflict: boolean(), chars: integer(), chunks: integer(), excerpt: string(), text: string(),
    },
    ["id", "key", "title", "subject", "source", "updated", "project", "projectLabel", "visibility", "area", "origin", "sourceRef", "recall", "corrects", "version", "legacy", "chars", "chunks", "excerpt", "text"],
  ),
  ShortMemory: closedObject(
    {
      taskId: string(), title: string(), goal: string(), status: { type: "string" }, updatedAt: integer(),
      facts: string(), factsExcerpt: string(), progress: string(), told: string(),
      state: nullable(ref("ConversationState")),
    },
    ["taskId", "title", "goal", "status", "updatedAt", "facts", "factsExcerpt", "progress", "told", "state"],
    "One conversation's short-term facts, progress and queued-message notes, read live from disk.",
  ),
  MemoryIndex: closedObject(
    {
      backend: { const: "sqlite-fts5" },
      status: { type: "string", enum: ["fresh", "unavailable"] },
      notes: integer(),
      chunks: integer(),
      fingerprint: nullable(string()),
    },
    ["backend", "status", "notes", "chunks", "fingerprint"],
  ),
  MemoryChunking: closedObject({ maxChars: integer(), overlap: integer() }, ["maxChars", "overlap"]),
  MemoryRetrieval: closedObject({ exact: string(), content: string(), fallback: string(), rebuild: string() }, ["exact", "content", "fallback", "rebuild"]),
  MemoryConflict: closedObject(
    { key: string(), project: string(), projectLabel: string(), ids: arr(string()) },
    ["key", "project", "projectLabel", "ids"],
  ),
  MemoryView: closedObject(
    { catalog: string(), notes: arr(ref("MemoryNote")), short: arr(ref("ShortMemory")), index: ref("MemoryIndex"), chunking: ref("MemoryChunking"), retrieval: ref("MemoryRetrieval"), conflicts: arr(ref("MemoryConflict")), truncated: boolean(), candidates: arr(ref("MemoryCandidate")) },
    ["catalog", "notes", "short", "index", "chunking", "retrieval", "conflicts", "truncated"],
  ),
  MemoryCandidate: closedObject({ id: string(), taskId: string(), createdAt: integer(), write: ref("MemoryWrite") }, ["id", "taskId", "createdAt", "write"]),
  MemoryReviewInput: closedObject({
    action: { type: "string", enum: ["accept", "reject"] },
    text: string(), area: ref("MemoryArea"), visibility: { type: "string", enum: ["project", "global"] },
  }, ["action"]),
  MemoryHit: closedObject(
    {
      id: string(), key: string(), title: string(), subject: string(), source: string(), updated: string(),
      project: string(), projectLabel: string(), visibility: { type: "string", enum: ["project", "global"] },
      area: ref("MemoryArea"), origin: ref("MemoryOrigin"), sourceRef: nullable(string()), recall: boolean(),
      version: integer(), whole: boolean(), ord: integer(), chunks: integer(), why: string(), excerpt: string(), text: string(),
    },
    ["id", "key", "title", "subject", "source", "updated", "project", "projectLabel", "visibility", "area", "origin", "sourceRef", "recall", "version", "whole", "ord", "chunks", "why", "excerpt", "text"],
  ),
  MemorySearch: closedObject({
    query: string(), hits: arr(ref("MemoryHit")), index: ref("MemoryIndex"),
    library: arr(closedObject({ id: string(), title: nullable(string()), url: string(), doi: nullable(string()), taskId: nullable(string()), rootId: nullable(string()), origin: ref("SavedSourceOrigin") }, ["id", "title", "url", "doi", "taskId", "rootId", "origin"])),
  }, ["query", "hits", "index", "library"]),
  Removed: closedObject({ removed: boolean() }, ["removed"]),
  Transcription: closedObject(
    {
      text: string("The recognized text. VicBot does not persist it; the client decides where to put it."),
      model: string("The configured provider model."),
      provider: string("The transcription endpoint host. No URL credentials or API key are returned."),
    },
    ["text", "model", "provider"],
    "One speech-to-text result.",
  ),
};

// WatchView is Watch plus change. Express the inheritance without relying on allOf in generated clients.
{
  const watch = schemas.Watch as { properties: Record<string, unknown>; required: string[] };
  const view = schemas.WatchView as { properties: Record<string, unknown>; required: string[] };
  const change = view.properties.change;
  view.properties = { ...watch.properties, change };
  view.required = [...watch.required, "change"];
}

const SCOPE_TEXT: Record<RouteScope, string> = {
  open: "No device token is required. The Host allowlist and the non-GET Origin rule still apply.",
  paired: "Any paired device may call this route, including a notify-scope device.",
  standard: "Requires a standard or full-scope device.",
  full: "Requires a full-scope device.",
};

const SECURITY = [{ bearerAuth: [] }, { queryToken: [] }];

interface QuerySpec {
  name: string;
  schema: Record<string, unknown>;
  required?: boolean;
  description?: string;
}

interface BodySpec {
  schema?: string;
  description?: string;
  example?: unknown;
  contentType?: string;
}

interface ResponseSpec {
  schema?: string | Record<string, unknown>;
  description?: string;
  example?: unknown;
  contentType?: string;
  fileTypes?: string[];
  sse?: boolean;
}

interface OperationSpec {
  summary: string;
  description?: string;
  tag: string;
  query?: QuerySpec[];
  header?: QuerySpec[];
  body?: BodySpec;
  response?: ResponseSpec;
  errors?: number[];
  scopeNote?: string;
}

const ok = (schema?: string, description = "OK", example?: unknown): ResponseSpec => ({ schema, description, example });

/** Exported for the contract test: every key must match one served route, and no served route may lack one. */
export const OPERATIONS: Record<string, OperationSpec> = {
  "GET /healthz": {
    summary: "Liveness probe",
    description: "For service managers and phones checking whether the daemon is up. Reveals no private data.",
    tag: "system",
    response: ok("Health", "The daemon is up.", { ok: true, version: VERSION, pid: 12345, uptimeSec: 3600, busy: 0 }),
  },
  "GET /v1/openapi.json": {
    summary: "This OpenAPI document",
    description: "The contract is generated from the daemon's live route table and operation metadata. It is open so a client project can generate types before pairing; it contains no conversation data.",
    tag: "system",
    response: { description: "An OpenAPI 3.1 document.", contentType: "application/json" },
    errors: [400],
  },
  "GET /v1/meta": {
    summary: "Daemon, device, harness and capability metadata",
    description: "Read this before showing capability-dependent controls. `capabilities` is additive: a client must hide a control when a capability is absent or false.",
    tag: "system",
    response: ok("Meta"),
  },
  "GET /v1/browser": {
    summary: "Open browser sessions",
    description: "Lists the task sessions the daemon is holding. It never returns a grant token, a cookie or a profile path. A session survives between runs of the same task, so a sign-in is not repeated every turn.",
    tag: "browser",
    response: ok("BrowserView", "The capability, its engine and its sessions.", { enabled: true, engine: "playwright", maxSessions: 3, sessions: [{ taskId: "t_0123456789", headful: false, url: "https://example.com/", openedAt: 1730000000000, lastUsed: 1730000001000, handoff: null }] }),
  },
  "POST /v1/browser/{action}": {
    summary: "Drive a task's browser",
    description: "One action per call: open, snapshot, click, fill, select, press, wait, back, reload, screenshot, switch, status, handoff, resume, close or reset. A harness sends its per-run `x-vicbot-browser` grant. A paired device sends its bearer token and a taskId. During handoff the grant can only read status. A standard or full paired device can resume the browser and answer the task's handoff card. Task trust governs act versus read. Browser actions are recorded as tool events and navigation as sources. Sessions accept public http(s) URLs and store cookies per task.",
    tag: "browser",
    body: { schema: "BrowserActionInput", example: { taskId: "t_0123456789", url: "https://example.com/" } },
    response: ok("BrowserResult", "The action result and a fresh page snapshot where one applies.", {
      ok: true,
      action: "snapshot",
      text: "# Example Domain\nhttps://example.com/\nMode: act — this session can click and type.\n\n## Page text\nThis domain is for use in illustrative examples.",
      url: "https://example.com/",
      title: "Example Domain",
      refs: 1,
      truncated: false,
      handoff: null,
    }),
    errors: [400, 404],
  },
  "POST /v1/tasks/{id}/browser": {
    summary: "Enable or disable a task's browser",
    description: "The person's per-task switch. Enabling it lets worker runs for this task use the daemon-held browser; the task's trust still decides whether a run may click and type or only read. Disabling revokes live grants and closes the session but keeps the task's browser profile. Standard scope.",
    tag: "browser",
    body: { schema: "BrowserSetting", example: { enabled: true, mode: "headless" } },
    response: ok("BrowserSettingResult"),
    errors: [400, 404],
  },
  "POST /v1/harness/reload": {
    summary: "Rescan and re-probe harness plugins",
    description: "Rebuilds the harness registry from manifests and publishes it atomically. The probes execute third-party commands with inherited credentials, so this needs full scope.",
    tag: "harness",
    response: ok("HarnessReload", "The refreshed registry and route mapping.", { reloadedAt: 1730000000000, harness: [], harnesses: [], mapping: {} }),
  },
  "GET /v1/harness/settings": {
    summary: "Read execution-engine settings",
    description: "Returns the disabled harness ids, sparse worker preferences keyed by `route/effort` (for example, `explore/quick`), and role preferences for worker, chair, verify and tune. A worker route/effort preference wins over the worker role default. Missing preferences use the normal manifest order. The disabled list includes ids whose plugins are currently absent so the UI can still offer to enable them. Paired devices may read this.",
    tag: "harness",
    response: ok("HarnessSettings", "Current disabled ids, explicit worker overrides and role defaults.", { disabled: ["pi"], preferred: { "explore/standard": "codex" }, rolePreferred: { verify: "pi" } }),
    errors: [500],
  },
  "PUT /v1/harness/settings": {
    summary: "Set or revert a worker preference",
    description: "Sets the preferred engine for one worker route/effort slot, or removes that override when `id` is null. The choice is persisted atomically and applies to new worker selections only. An explicit @harness designation wins, reviewers and chairs keep their role defaults, a preference that is disabled or unavailable falls back to the normal order, and a required web capability is honored when a web-capable harness is available. Full scope.",
    tag: "harness",
    body: { schema: "HarnessPreferenceInput", example: { route: "explore", effort: "standard", id: "codex" } },
    response: ok("HarnessSettings", "The settings after the change.", { disabled: [], preferred: { "explore/standard": "codex", "explore/quick": "pi" }, rolePreferred: {} }),
    errors: [500],
  },
  "GET /v1/harness/roles": {
    summary: "Read role-level execution-engine settings",
    description: "Returns disabled ids, worker route/effort preferences and role preferences. A worker route/effort preference wins over the worker role default. Paired devices may read this.",
    tag: "harness",
    response: ok("HarnessSettings"),
    errors: [500],
  },
  "PUT /v1/harness/roles": {
    summary: "Set or revert a role engine",
    description: "Sets the preferred engine for worker, chair, verify or tune, or removes the override with a null id. Applies to new selections; availability, capabilities, explicit designations and worker route/effort preferences still take precedence. Full scope.",
    tag: "harness",
    body: { schema: "HarnessRolePreferenceInput", example: { role: "verify", id: "pi" } },
    response: ok("HarnessSettings"),
    errors: [400, 500],
  },
  "POST /v1/harness/{id}/disable": {
    summary: "Stop loading a harness",
    description: "Adds the id to the disabled list in harness-state.json and hot-reloads. Built-ins can be disabled too. Running tasks keep the adapter they started with; new selections fail over. Full scope.",
    tag: "harness",
    response: ok("HarnessToggle"),
  },
  "POST /v1/harness/{id}/enable": {
    summary: "Load a disabled harness again",
    description: "Removes the id from the disabled list and hot-reloads. A user plugin whose current form was never allowed opens a plugin card instead of loading. Full scope.",
    tag: "harness",
    response: ok("HarnessToggle"),
  },
  "POST /v1/feedback": {
    summary: "Send feedback to the maintainer",
    description: "Stores the message, then emails it to the maintainer with the Agent Mail CLI when it is installed and signed in on this host; unsent messages are retried. Otherwise the response carries a mailto: link. Only the text, the optional contact, the VicBot version and the OS are sent. At most 10 per hour.",
    tag: "system",
    body: { schema: "FeedbackInput", example: { text: "The board is great.", contact: "me@example.com" } },
    response: ok("FeedbackResult"),
    errors: [400],
  },
  "GET /v1/update": {
    summary: "Last update check, and what this host could install",
    description:
      "The result of the most recent check, how this daemon would install a release (`host`), and the last install attempt (`install`). The host block decides whether the page offers a button at all: a binary install replaces the executable, an installer belongs to the OS, and a host with neither gets a download link. Readable by a standard device.",
    tag: "system",
    response: ok("UpdateView"),
  },
  "POST /v1/update/check": {
    summary: "Check GitHub for updates",
    description: "Runs `git fetch` for the upstream branch and compares it with HEAD. Never changes the working tree. Full scope.",
    tag: "system",
    response: ok("UpdateCheck"),
  },
  "POST /v1/update/apply": {
    summary: "Update and restart a git checkout",
    description: "Fast-forwards the checkout to its upstream branch, runs `bun install` if the lockfile changed (rolling back on failure), then restarts the daemon. Refuses a checkout with uncommitted changes or local commits. Full scope.",
    tag: "system",
    response: ok("UpdateApply"),
  },
  "POST /v1/update/install": {
    summary: "Download and install the published release",
    description:
      "Starts a background install and returns its first state; progress arrives on `GET /v1/update` and as a `update-install` SSE frame. A compiled daemon fetches the matching `vicbot-<os>-<arch>` asset, verifies it against the release's `SHA256SUMS`, runs it once to prove it reports the new version, swaps the executable (keeping the previous one as `<name>.before-<version>`), and restarts into it. A daemon inside a desktop app, or on Windows, downloads the installer and opens it; the OS finishes that install. Refused unless the release is newer, the download is https, and it fits the size cap; a checksum mismatch deletes the download and changes nothing. Full scope. 409 while an install is already running, 400 for an unknown action.",
    tag: "system",
    body: { schema: "UpdateInstallAction", example: { action: "start", allowUnverified: false } },
    response: ok("UpdateInstallView"),
    errors: [400, 409],
  },
  "GET /v1/telemetry": {
    summary: "Usage statistics status and preview",
    description: "The stored answer, whether a report will be sent, and the exact next report. Reports carry counts, versions, built-in harness ids and model names only; never message text, prompts, titles, paths, device names or keys. Full scope.",
    tag: "system",
    response: ok("TelemetryView"),
  },
  "POST /v1/telemetry/enable": {
    summary: "Send anonymous usage statistics",
    description: "Records consent. At most one report a day is sent while an endpoint is configured and no environment opt-out is set. Full scope.",
    tag: "system",
    response: ok("TelemetryStatus"),
  },
  "POST /v1/telemetry/disable": {
    summary: "Stop sending usage statistics",
    description: "Records the refusal; nothing more is sent. Full scope.",
    tag: "system",
    response: ok("TelemetryStatus"),
  },
  "GET /v1/stream": {
    summary: "Server-sent events",
    description:
      "Opens a `text/event-stream`. Relay clients use the Authorization header. The stream starts with `: ready`, then replays up to 500 missed thread rows when `cursor` is non-zero, then forwards live BusMessage frames. Heartbeat comment `: ping` every 15 seconds. There is no SSE `event:` or `id:` field; every frame is a default message event containing a JSON BusMessage. Reconnect with the last thread-row id as `cursor`; task, card, note, decision and attachment state must be refetched after a gap.",
    tag: "thread",
    query: [
      { name: "cursor", schema: { type: "integer", minimum: 0 }, description: "Last thread-row id already seen. 0 or absent means no replay." },
    ],
    response: { sse: true, description: "BusMessage frames. A frame is `data: <json>\\n\\n`; comments are ignored by EventSource." },
  },
  "GET /v1/thread": {
    summary: "Thread rows after a cursor",
    description: "Returns up to 300 rows in ascending id order. Poll for gaps or use /v1/stream; pass the last row id you saw as `after`. `cursor` belongs to the SSE replay, not to this route.",
    tag: "thread",
    query: [{ name: "after", schema: { type: "integer", minimum: 0 }, description: "Return rows with id greater than this." }],
    response: { schema: arr(ref("ThreadRow")), description: "An array of ThreadRow." },
  },
  "GET /v1/thread/page": {
    summary: "One bounded page of older history",
    description:
      "Returns up to `before` rows strictly older than `anchor`, oldest first, capped at 200. Anchor zero starts at the newest rows. Suppressed rows are omitted. `conversation` scopes the page to one root conversation and all its children; without it the page covers Home. `olderId` is the oldest returned row and is the exclusive anchor for the next request; it is null at the beginning of history. Read-only and open to paired devices.",
    tag: "thread",
    query: [
      { name: "anchor", schema: { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER }, description: "Exclusive oldest row id already held; 0 starts at the newest rows." },
      { name: "before", schema: { type: "integer", minimum: 1, maximum: 200 }, description: "Older rows to return; default 40." },
      { name: "conversation", schema: { type: "string" }, description: "Optional root conversation id." },
    ],
    response: ok("ThreadPage"),
    errors: [400],
  },
  "GET /v1/search": {
    summary: "Search conversations, messages and the Library locally",
    description:
      "SQLite FTS5 with the trigram tokenizer over root conversations (title and goal) and message text, plus a bounded local scan of saved Library metadata. Every whitespace-separated term must match each group; up to 8 terms are used and the query is 2–200 characters. Terms of three or more characters match substrings through the word index, including Chinese, Japanese and Korean character runs. A query containing a shorter term uses a bounded local substring scan instead, because the trigram index cannot match it; the `note` says so. Suppressed thread rows are excluded. Library results contain saved URLs and metadata only, never page bodies, and are bounded by the same `limit` as each other group. Snippets are plain parts with a `hit` flag, never HTML. Read-only and open to paired devices.",
    tag: "thread",
    query: [
      { name: "q", schema: { type: "string", minLength: 2, maxLength: 200 }, required: true, description: "Search terms." },
      { name: "limit", schema: { type: "integer", minimum: 1, maximum: 25 }, description: "Per-group result bound; default 10." },
    ],
    response: ok("SearchView"),
    errors: [400],
  },
  "GET /v1/thread/{id}/context": {
    summary: "A bounded window around one message",
    description:
      "Returns the message, up to `before` older and `after` newer messages from the same conversation (default 30 each, maximum 100), plus the tasks needed to resolve the conversation. Suppressed rows are omitted. `hasOlder` and `hasNewer` say whether the conversation continues beyond the window; `olderId` and `newerId` name the adjacent messages, so a client holding that row knows the view is contiguous there. This is how a client opens an older search hit that is not in the newest 300 thread rows. Read-only and open to paired devices.",
    tag: "thread",
    query: [
      { name: "before", schema: { type: "integer", minimum: 0, maximum: 100 }, description: "Older rows to include; default 30." },
      { name: "after", schema: { type: "integer", minimum: 0, maximum: 100 }, description: "Newer rows to include; default 30." },
    ],
    response: ok("ThreadContextView"),
    errors: [400, 404],
  },
  "GET /v1/tasks": {
    summary: "Recent conversations",
    description: "Up to 300 tasks ordered by last update, newest first.",
    tag: "tasks",
    response: { schema: arr(ref("Task")), description: "An array of Task." },
  },
  "GET /v1/usage": {
    summary: "Recorded spend across every conversation",
    description: "Read-only. Running runs are counted but excluded from totals until they end. Missing cost is labeled, never treated as zero.",
    tag: "usage",
    response: ok("UsageView"),
  },
  "GET /v1/trace/{traceId}": {
    summary: "One request, end to end",
    description:
      "The trace of a single request: when it was received, queued, when an attempt was issued, when a run started, the observed model requests, retrievals and tools, the first answer a person could read, when a client rendered it, and how it ended. A stage that was not observed is null rather than guessed: a real adapter that reported no usage leaves model requests unknown. Nothing here contains a prompt, an answer or a file body.",
    tag: "usage",
    response: ok("TraceView"),
    errors: [404],
  },
  "POST /v1/trace/{traceId}/visible": {
    summary: "The client saw the answer",
    description: "Reported by a client when this request's answer is readable: the page in the foreground, the row laid out, and the row intersecting the viewport. A hidden conversation reports nothing; a row that comes into view later reports once. Only the first report counts, so a retry cannot move the number. Open, because it carries no content and the trace already exists.",
    tag: "usage",
    body: { schema: "ClientReading", example: { clientMs: 43.5 } },
    response: ok(undefined, "OK", { ok: true, traceId: "tr_1a2b3c4d5e6f" }),
    errors: [404],
  },
  "POST /v1/trace/{traceId}/painted": {
    summary: "The answer was painted",
    description: "The second half of the same report: the browser had painted it. Distinguishes \"the bytes arrived\" from \"a person could read it\". A paint time is an estimate — a browser cannot observe its own compositor — and the estimate is recorded as one.",
    tag: "usage",
    body: { schema: "ClientReading", example: { clientMs: 47, estimate: true } },
    response: ok(undefined, "OK", { ok: true, traceId: "tr_1a2b3c4d5e6f" }),
    errors: [404],
  },
  "GET /v1/usage/requests": {
    summary: "The runs behind that spend, over a chosen window",
    description:
      "One row per run, newest first, with the window's totals. The totals cover every row in the window before the filters, so a filtered table still reports the window's real spend; matched and total say how much of it is shown. A run in flight is listed and counts toward no total. Nothing is estimated.",
    tag: "usage",
    query: [
      { name: "period", schema: { type: "string", enum: ["day", "week", "month", "all"] }, description: "Host-local calendar window. Defaults to day." },
      { name: "q", schema: { type: "string" }, description: "Case-insensitive match on the conversation, harness, model, purpose or outcome." },
      { name: "harness", schema: { type: "string" }, description: "Exact harness id." },
      { name: "outcome", schema: { type: "string" }, description: "Exact outcome, as listed in the response's outcomes." },
      { name: "limit", schema: { type: "integer", minimum: 1, maximum: 500 }, description: "Rows per page. Defaults to 50." },
      { name: "offset", schema: { type: "integer", minimum: 0 }, description: "Rows to skip. Defaults to 0." },
    ],
    response: ok("UsageRequestsView"),
    errors: [400],
  },
  "GET /v1/system": {
    summary: "Daemon health, storage and queue counts",
    description:
      "A read-only operational summary: runtime identity and uptime, memory, database/WAL/log sizes, live record counts, harness probe and breaker state, and today's host-wide spend guard. Counts are exact reads of what is stored, not a claim about content quality. It carries no absolute paths, environment values, prompts, message text or tokens.",
    tag: "system",
    response: ok("SystemView", "A read-only operational summary.", {
      version: "1.0.0",
      bun: "1.4.2",
      platform: "darwin",
      arch: "arm64",
      pid: 4321,
      mode: "production",
      startedAt: 1730000000000,
      uptimeSec: 3600,
      time: 1730003600000,
      memory: { rss: 118000000, heapUsed: 42000000, heapTotal: 61000000 },
      storage: { databaseBytes: 5242880, walBytes: 32768, logBytes: 8192, logFiles: 1 },
      counts: {
        tasks: 24,
        openTasks: 3,
        conversations: 6,
        runs: 51,
        runningRuns: 1,
        messages: 180,
        openCards: 2,
        watchesArmed: 1,
        watchesDue: 0,
        watchDeliveriesPending: 0,
        attachments: 4,
        attachmentBytes: 1048576,
        library: 12,
      },
      harness: [{ id: "null", name: "Null harness", available: true, probeAvailable: true, state: "ok", retryAt: null, problem: null }],
      dailyCap: {
        limitUsd: 5,
        problem: null,
        spentUsd: 1.25,
        recordedUsd: 1.25,
        heldUsd: 0,
        reservedUsd: 0,
        remainingUsd: 3.75,
        reached: false,
        resetsAt: 1730073600000,
        costUnknownRuns: 0,
        runningRuns: 0,
        truncated: false,
      },
    }),
  },
  "GET /v1/wecom-kf/pair": {
    summary: "Read the WeChat Customer Service binding status",
    description: "Reports whether pairing is enabled, whether a customer is bound and when a pending link expires.",
    tag: "system",
    response: ok("WecomKfBinding"),
  },
  "POST /v1/wecom-kf/pair": {
    summary: "Create a one-time WeChat Customer Service pairing link",
    description: "Requests a provider contact link for the configured account and replaces the previous pending pairing.",
    tag: "system",
    response: ok("WecomKfOffer"),
    errors: [502, 503],
  },
  "DELETE /v1/wecom-kf/pair": {
    summary: "Remove the paired WeChat user and invalidate the pending link",
    description: "Revokes scan-based access to the configured customer service account and clears any pending pairing.",
    tag: "system",
    response: ok("WecomKfUnbound"),
  },
  "GET /v1/system/logs": {
    summary: "Recent sanitized daemon events",
    description:
      "Newest-first records from the active JSONL event log, bounded to the newest 256 KiB and at most 200 records. The log stores an allowlisted detail subset and is redacted at write time, and each record is redacted again when read. Malformed lines are counted, never returned. Needs a full-scope device; older rotated files are not read.",
    tag: "system",
    query: [{ name: "limit", schema: { type: "integer", minimum: 1, maximum: 200 }, description: "Records to return; default 50." }],
    response: ok("SystemLogView", "Recent sanitized event records.", {
      entries: [
        {
          ts: "2026-11-29T07:00:00.000Z",
          level: "info",
          event: "daemon.started",
          version: "1.0.0",
          pid: 4321,
          details: { version: "1.0.0", count: 1 },
        },
      ],
      limit: 50,
      exists: true,
      truncated: false,
      malformed: 0,
    }),
    errors: [400],
  },
  "GET /v1/tasks/{id}": {
    summary: "One conversation's full detail",
    description: "Returns the task, its runs, stored events, checks, notes, cards, sessions, children, parent and the newest 100 ledger rows.",
    tag: "tasks",
    response: ok("TaskDetail"),
    errors: [404],
  },
  "GET /v1/tasks/{id}/snapshots/{runId}": {
    summary: "One run's workspace capture",
    description: "The paths, kinds, sizes and modes captured before the run, plus the change list observed after it. File contents and hashes stay on the daemon. A change list is evidence of a difference, not proof the harness made every edit. Returns 404 when the run has no capture or its manifest is missing.",
    tag: "tasks",
    response: ok("SnapshotDetail", "The capture and its observed changes.", {
      snapshot: {
        id: "t4b951f2f78-r7c2a91d0e33",
        taskId: "t4b951f2f78",
        runId: "r7c2a91d0e33",
        cwd: "/home/me/project",
        createdAt: 1730000000000,
        complete: true,
        files: 1,
        dirs: 0,
        bytes: 6,
        excluded: 0,
        skipped: 0,
        changes: { observedAt: 1730000001000, complete: true, reason: null, added: 1, modified: 0, deleted: 0, paths: [{ path: "note.txt", kind: "added" }], truncated: false },
      },
      id: "t4b951f2f78-r7c2a91d0e33",
      taskId: "t4b951f2f78",
      runId: "r7c2a91d0e33",
      cwd: "/home/me/project",
      createdAt: 1730000000000,
      complete: true,
      bytes: 6,
      files: [{ path: "keep.txt", kind: "file", size: 6, mode: 420 }],
      filesTruncated: false,
      dirs: [],
      dirsTruncated: false,
      skipped: [],
      excluded: [],
      pathsTruncated: false,
    }),
    errors: [404],
  },
  "GET /v1/tasks/{id}/snapshots/{runId}/restore": {
    summary: "Read-only restore preview",
    description: "Compares a capture with the working folder now and reports the writes, deletes, new and removed directories a restore would need. Every content blob a write would use is checked against its manifest hash; an incomplete capture, a moved folder, a special file, a conflicting excluded directory or an unusable blob is a blocker. Nothing is written. Applying a restore is not implemented.",
    tag: "tasks",
    response: ok("RestorePreview", "The plan and its blockers; no files changed.", {
      taskId: "t4b951f2f78",
      runId: "r7c2a91d0e33",
      capture: { cwd: "/home/me/project", createdAt: 1730000000000, files: 1, dirs: 0, bytes: 6 },
      observedAt: 1730000001000,
      complete: true,
      blockers: [],
      actions: { write: 1, delete: 1, mkdir: 0, rmdir: 0, keep: 0, unchanged: 0 },
      paths: [
        { path: "note.txt", action: "delete", kind: "file" },
        { path: "keep.txt", action: "write", kind: "file" },
      ],
      truncated: false,
      blobs: { checked: 1, ok: 1, bytes: 6, issues: [], issueCount: 0 },
      note: "Read-only preview. Nothing in the working folder was changed. Applying a restore is not implemented yet.",
    }),
    errors: [404, 409, 429, 503],
  },
  "GET /v1/tasks/{id}/usage": {
    summary: "Recorded spend for one conversation tree",
    description: "The same UsageView scoped to the task's root conversation.",
    tag: "usage",
    response: ok("UsageView"),
    errors: [404],
  },
  "GET /v1/tasks/{id}/handoff": {
    summary: "Deterministic handoff sheet",
    description: "A one-page handoff built from the task ledger: goal, confirmed decisions and plan changes, latest checks, artifact paths and SHA-256 receipts, unfinished branches, and the next step. It makes no model call, fetches nothing and writes nothing.",
    tag: "tasks",
    response: ok("HandoffSheet"),
    errors: [404],
  },
  "GET /v1/tasks/{id}/team": {
    summary: "Discussion and shared board",
    description: "Read from the record; this never calls a model. Agent conclusions are claims, not evidence.",
    tag: "tasks",
    response: ok("Team"),
    errors: [404],
  },
  "GET /v1/tasks/{id}/sources": {
    summary: "Observed and reported source ledger",
    description: "URLs observed in the conversation tree, deduplicated and labeled. This is not a fetch log: an observed URL does not prove the page was read, and a harness-reported fetch remains unverified.",
    tag: "research",
    response: ok("SourcesView"),
    errors: [404],
  },
  "GET /v1/tasks/{id}/citations": {
    summary: "Claim-level citation extraction",
    description: "Reads the conversation's final answer and attaches URLs and [n] markers to the sentence where they appear. It does not judge entailment.",
    tag: "research",
    response: ok("CitationView"),
    errors: [404],
  },
  "GET /v1/tasks/{id}/evidence": {
    summary: "Evidence bundle, bibliography or reading copy",
    description: "JSON is the default. `format=md`, `html`, `bibtex`/`bib` or `ris` returns a file built from the record; nothing is fetched and no model is called. The HTML reading copy is self-contained, has no scripts or external assets, escapes record text and is intended for the browser's print-to-PDF action; it is not a generated PDF.",
    tag: "research",
    query: [{ name: "format", schema: { type: "string", enum: ["json", "md", "html", "bibtex", "bib", "ris"] }, description: "Response format. Default json." }],
    response: {
      schema: "EvidenceBundle",
      description: "EvidenceBundle for json; text/markdown, text/html, application/x-bibtex or application/x-research-info-systems for the file formats.",
      fileTypes: ["text/markdown", "text/html", "application/x-bibtex", "application/x-research-info-systems"],
    },
    errors: [400, 404],
  },
  "GET /v1/cards": {
    summary: "Cards",
    description: "Open cards across every conversation, or all recent cards. Newest first, capped at 200.",
    tag: "cards",
    query: [{ name: "open", schema: { type: "string", enum: ["1"] }, description: "Only open cards." }],
    response: { schema: arr(ref("Card")), description: "An array of Card." },
  },
  "GET /v1/decisions": {
    summary: "The person's decision queue",
    description: "Derived on read from open cards, waiting tasks and manual decisions. Stars and order are personal metadata and never enter a prompt or evidence bundle.",
    tag: "cards",
    response: ok("DecisionView"),
  },
  "GET /v1/kg": {
    summary: "Concepts in the knowledge graph",
    description: "The concepts this host has seen in conversations, saved sources and long-term memory, with how many records mention each. Unconfirmed concepts that occur only once are counted but kept out of the list, and hidden ones are omitted: an automatic extraction is a candidate, not a claim. Sort by recency, count or label.",
    tag: "library",
    query: [
      { name: "q", schema: { type: "string" }, description: "Substring of the label." },
      { name: "sort", schema: { type: "string", enum: ["recent", "count", "label"] }, description: "Default 'recent'." },
      { name: "kind", schema: { type: "string", enum: ["topic", "method", "dataset", "tool", "person", "venue", "field"] } },
      { name: "all", schema: { type: "string", enum: ["0", "1"] }, description: "'1' includes single-occurrence guesses." },
      { name: "limit", schema: { type: "integer" }, description: "At most 400." },
    ],
    response: ok("KeywordListView"),
  },
  "POST /v1/kg/rebuild": {
    summary: "Rebuild the concept graph from the record",
    description: "Re-derives mentions from conversations (the person's messages, the title, the final answer), saved sources and long-term memory. Deterministic and local: no model call, no network, no process. A rebuild never confirms a concept, so it can only add candidates the list hides until they recur.",
    tag: "library",
    response: ok(undefined, "How much was read.", { artifacts: 212, mentions: 1840, nodes: 640, ms: 1200 }),
  },
  "POST /v1/kg/proposal/{id}": {
    summary: "Answer a keyword offer",
    description: "Records which of the offered keywords the person kept, plus anything they typed. A pre-selected keyword is counted at 70% of the weight of one the person actually picked or typed: leaving the defaults alone is not the same statement as choosing. Skipping records no mention and stops the offer being shown again.",
    tag: "library",
    body: {
      schema: "KeywordProposalAnswer",
      example: { selected: ["single-cell sequencing"], explicit: ["single-cell sequencing"], custom: ["Perturb-seq"] },
    },
    response: ok("KeywordProposal"),
    errors: [404],
  },
  "GET /v1/kg/{id}": {
    summary: "One concept",
    description: "The concept, the records that mention it (notes, conversations, saved sources) with the sentence each came from, the concepts that share those records, a monthly timeline, and the conversations that mention it without finishing — the work still owed to it.",
    tag: "library",
    response: ok("KeywordDetail"),
    errors: [404],
  },
  "POST /v1/kg/{id}": {
    summary: "Rename, pin, hide or retype a concept",
    description: "A rename keeps the id and records the old label as an alias, so later text still resolves. Hiding removes it from the list and from future offers without touching the records. Renaming onto an existing label is refused rather than merged silently.",
    tag: "library",
    body: { schema: "KeywordNodeInput", example: { label: "single-cell sequencing", pinned: true } },
    response: ok("KeywordNode"),
    errors: [404],
  },
  "GET /v1/library": {
    summary: "Saved sources",
    description: "Search covers title, URL, note, tags, provenance, status, authors, venue, DOI and year. The dialog renders at most 200 rows; JSON is complete up to the library cap.",
    tag: "library",
    query: [
      { name: "q", schema: { type: "string" }, description: "Case-insensitive substring search." },
      { name: "tag", schema: { type: "string" }, description: "Exact tag filter." },
    ],
    response: ok("LibraryView"),
  },
  "POST /v1/library": {
    summary: "Save a source",
    description: "Saves a public URL with optional metadata. Re-saving the same normalized URL fills blanks; an exact DOI also dedupes. A title or note you already have is never overwritten.",
    tag: "library",
    body: { schema: "SaveSourceInput", example: { url: "https://example.org/paper", title: "A paper", tags: ["methods"] } },
    response: ok("SaveSourceResult", "The saved row and whether it was created or merged.", { item: { id: "lib_0123456789", url: "https://example.org/paper", title: "A paper", note: "", tags: ["methods"], origin: "manual", originDetail: null, taskId: null, rootId: null, createdAt: 1730000000000, updatedAt: 1730000000000, status: "unchecked", checkedAt: null, httpStatus: null, contentType: null, bytes: null, checkError: null }, created: true }),
  },
  "POST /v1/library/lookup": {
    summary: "Find a paper from one box",
    description: "Parses a DOI, arXiv id/URL, public URL, title, “title by author”, author, `topic:`, or a PubMed-style keyword phrase such as `FOLFIRINOX pancreatic cancer Conroy NEJM` (trailing author/journal are separated into fields). A DOI or direct URL is exact; everything else returns at most three ranked candidates. Nothing is saved. Search tries OpenAlex, then PubMed when OpenAlex has no usable result; Crossref confirms a DOI fallback. A pasted public URL that is not a DOI or arXiv link is resolved locally and works at standard scope; every provider query needs full scope.",
    tag: "library",
    scopeNote: "The route accepts standard scope only for an ordinary public URL; a DOI, arXiv link or any provider query additionally requires full scope and returns 403 otherwise.",
    body: { schema: "LookupInput", example: { query: "Array programming with NumPy" } },
    response: {
      schema: "PaperLookupResult",
      example: {
        parsed: { kind: "title", title: "Array programming with NumPy" },
        exact: false,
        candidates: [
          { url: "https://doi.org/10.1038/s41586-020-2649-2", title: "Array programming with NumPy", authors: ["A. Author"], year: 2020, venue: "Nature", doi: "10.1038/s41586-020-2649-2", kind: "article", provider: "openalex", match: "title", savedId: null },
        ],
        providers: ["openalex"],
        fetchedAt: 1730000000000,
        note: null,
      },
    },
  },
  "POST /v1/papers": {
    summary: "Forward a post about a paper",
    description: "Parses the post locally, saves one durable library record, and recalls related saved records and long-term memory notes by exact title/author/tag/DOI mention and term overlap. Memory notes come from the derived FTS5 chunk index; a note is scored on its whole text and its closest chunk, and the excerpt is that exact chunk with `ord`/`chunks` giving its position. With `brief` (the default) it also starts an explore task whose context blocks are the paper, the recalled rows and the recalled notes, under a judge contract that requires exact quotation and labels speculation. A public `mp.weixin.qq.com` article link is not fetched by default; its card title, description, commentary and tags are still saved. Set `read: true` (or the account-wide `VICBOT_WECHAT_READ_ARTICLES=1`) to fetch one page and structurally extract article metadata, academic metadata and numbered evidence. A DOI, arXiv id or publisher link becomes the paper; otherwise title/keyword/topic catalogs are searched and only a strong title match is selected automatically. Uncertain candidates stay visible. When readable evidence exists, a separate task extracts the research question, conclusions, methods, data, findings, limitations and gaps, with every claim checked against saved evidence ids. The same article under different `chksm`/`scene` share parameters resolves to one record. Social-only links are refused because they do not identify a paper.",
    tag: "library",
    scopeNote: "Requires standard scope. Explicit DOI/arXiv intake may query a public metadata catalog; speculative article-recovery provider requests need full scope. Page fetching for WeChat still requires read: true or the account-wide opt-in.",
    body: { schema: "PaperIntakeInput", example: { text: "New paper on retrieval: https://arxiv.org/abs/2401.12345 #RAG", effort: "standard", read: false } },
    response: ok("PaperIntakeResult"),
    errors: [400],
  },
  "GET /v1/library/export": {
    summary: "Export the library",
    description: "Returns the whole library as a BibTeX or RIS attachment. The export never fetches a saved URL.",
    tag: "library",
    query: [{ name: "format", schema: { type: "string", enum: ["bibtex", "bib", "ris"] }, description: "Default bibtex." }],
    response: { description: "A file attachment.", fileTypes: ["application/x-bibtex", "application/x-research-info-systems"] },
    errors: [400],
  },
  "POST /v1/library/{id}/update": {
    summary: "Edit a saved source",
    description: "An empty string clears a text field; authors: [] and year: null clear those fields. Any metadata edit makes the metadata manual again.",
    tag: "library",
    body: { schema: "UpdateSourceInput", example: { title: "Corrected title" } },
    response: ok("SavedSource"),
    errors: [404],
  },
  "POST /v1/library/{id}/delete": {
    summary: "Remove a saved source",
    description: "Deletes the saved row only. Conversations, citations and evidence bundles are separate records and are unchanged.",
    tag: "library",
    response: ok("Removed"),
    errors: [404],
  },
  "POST /v1/library/{id}/check": {
    summary: "Check a saved URL once",
    description: "Fetches through the guarded fetcher and stores only status, HTTP code, content type, byte count, error text and time. The body is never stored. Reachability is not support for a claim.",
    tag: "library",
    response: ok("SavedSource"),
    errors: [404],
  },
  "GET /v1/library/{id}/article": {
    summary: "Read a saved article",
    description: "Returns the saved WeChat metadata, academic identifiers, numbered evidence, fallback recovery candidates, structured understanding and the bounded extracted article text. It reads previously stored data only: it never fetches the page, executes scripts, or exposes a host filesystem path.",
    tag: "library",
    response: ok("ArticleDetail"),
    errors: [404],
  },
  "POST /v1/library/{id}/article/understand": {
    summary: "Understand a saved article",
    description: "Starts or reuses the separate content-understanding task for a saved article with readable evidence. With force:true it starts a fresh task instead of reusing the current one. The task receives only the numbered saved excerpts and must return the structured reading with valid evidence ids; unsupported details remain gaps. It does not fetch the article again. Requires standard scope.",
    tag: "library",
    body: { schema: "ArticleUnderstandInput", example: { effort: "standard", force: false } },
    response: ok("ArticleUnderstandResult"),
    errors: [400, 404],
  },
  "GET /v1/attachments": {
    summary: "Unclaimed files",
    description: "Files not yet attached to a message, newest 100. Bytes never leave the host through this view.",
    tag: "attachments",
    response: ok("AttachmentListView"),
  },
  "POST /v1/attachments": {
    summary: "Upload a file",
    description: "Send raw file bytes with the name in `x-vicbot-name` (URL encoding allowed). PDF and ZIP uploads are capped at 20 MiB and text formats at 2 MiB. ZIP uploads retain the archive and index bounded UTF-8 excerpts. Uploaded files are untrusted person input.",
    tag: "attachments",
    header: [
      { name: "x-vicbot-name", required: true, schema: { type: "string" }, description: "File name, URL-encoded if needed." },
      { name: "content-type", schema: { type: "string" }, description: "Optional declared MIME type. Kind is detected from bytes and extension." },
    ],
    body: {
      contentType: "application/octet-stream",
      description: "Raw file bytes.",
    },
    response: ok("AttachmentUpload"),
    errors: [409, 413, 415, 429, 500],
  },
  "GET /v1/attachments/search": {
    summary: "Full-text file search",
    description: "SQLite FTS5 over extracted text. The first 8 whitespace-separated terms must all match; query length is 2–200 characters. Returns up to 20 hits; `truncated` says more matched, and `note` states when terms were dropped or CJK matching is limited.",
    tag: "attachments",
    query: [{ name: "q", schema: { type: "string", minLength: 2, maxLength: 200 }, required: true, description: "Search terms." }],
    response: ok("AttachmentSearchView"),
  },
  "POST /v1/transcribe": {
    summary: "Transcribe one recording",
    description:
      "Sends one raw audio body to the OpenAI-compatible endpoint configured with VICBOT_ASR_URL (or OpenAI when OPENAI_API_KEY is set). VicBot validates the declared audio type, caps the body, applies a timeout and returns only text; it does not store the recording or transcript. The provider sees the audio. `language` overrides VICBOT_ASR_LANGUAGE for this request. Standard scope.",
    tag: "attachments",
    query: [{ name: "language", schema: { type: "string" }, description: "Optional ISO language such as zh, en or zh-CN." }],
    header: [{ name: "content-type", required: true, schema: { type: "string" }, description: "One of audio/webm, audio/ogg, audio/mp4, audio/mpeg, audio/wav or audio/flac, optionally with codec parameters." }],
    body: {
      contentType: "audio/webm",
      description: "Raw recorded audio. The default cap is 20 MiB; the daemon refuses to buffer past VICBOT_ASR_MAX_BYTES.",
    },
    response: ok("Transcription", "The recognized text and provider labels.", { text: "Write a summary of the attached paper.", model: "whisper-1", provider: "api.openai.com" }),
    errors: [400, 413, 415, 502, 503],
  },
  "GET /v1/attachments/{id}": {
    summary: "Download a file",
    description: "Returns the stored bytes with the recorded MIME type and an attachment Content-Disposition.",
    tag: "attachments",
    response: { description: "The file bytes.", fileTypes: ["*/*"] },
    errors: [404],
  },
  "POST /v1/attachments/{id}/delete": {
    summary: "Delete a stored file",
    description: "Deletes the metadata row and, when no other row shares it, the stored bytes. An unknown id returns `{removed:false}` rather than 404. A file still uploading returns 409 and is not removed. A file already attached to a conversation can be deleted; later turns no longer see it, though text already sent to a harness remains in that run's record.",
    tag: "attachments",
    response: ok("Removed"),
    errors: [409],
  },
  "GET /v1/attachments/{id}/pages/{page}": {
    summary: "Read one page of a stored PDF",
    description:
      "Extracted text of one physical page of one stored file, for reading in the client. It is not a rendering and carries no layout: \`text\` is what was extracted, \`chars\` is the whole page, \`shown\` is how much of it came back and \`note\` says so when they differ. The page is capped for display independently of what a run is given. A page past the end, a file that is gone, or a file that is not a PDF is refused with the reason; another page or another file is never returned in its place.",
    tag: "attachments",
    response: ok("AttachmentPageView"),
    errors: [400, 404, 409],
  },
  "GET /v1/tasks/{id}/attachments": {
    summary: "Files attached to a conversation",
    tag: "attachments",
    response: ok("AttachmentsView"),
    errors: [404],
  },
  "GET /v1/market": {
    summary: "Domain packs",
    description: "Declarative personas, skills, reading and tool links. Installing a pack never runs code and never changes trust, budget, checks or verdicts.",
    tag: "market",
    query: [
      { name: "q", schema: { type: "string" }, description: "Search names, summaries, tags and skills." },
      { name: "discipline", schema: { type: "string" }, description: "Exact discipline filter." },
    ],
    response: ok("MarketView"),
  },
  "GET /v1/market/wechat-connection": {
    summary: "WeChat connection plugin status",
    tag: "market",
    response: ok("WechatPluginView"),
  },
  "PUT /v1/market/wechat-connection": {
    summary: "Install or uninstall the built-in WeChat connection",
    description: "Starts or stops WeChat channel services on this host. Existing account settings and bindings are retained.",
    tag: "market",
    body: { schema: "WechatPluginInput", example: { installed: true } },
    response: ok("WechatPluginView"),
  },
  "GET /v1/market/telegram": {
    summary: "Telegram plugin status",
    description: "Installation, whether a bot token exists, the bot identity when Telegram can be reached, and the private chats the bridge serves.",
    tag: "market",
    response: ok("TelegramConnectorView"),
  },
  "PUT /v1/market/telegram": {
    summary: "Install or uninstall the Telegram plugin",
    description: "Installing restarts the bridge with the saved token and chats; uninstalling stops polling immediately. The token and chat list are kept, so reinstalling resumes without rescanning.",
    tag: "market",
    body: { schema: "WechatPluginInput", example: { installed: true } },
    response: ok("TelegramConnectorView"),
  },
  "POST /v1/market/telegram": {
    summary: "Configure Telegram, or connect a chat by scanning",
    description: "`token` validates a @BotFather token with getMe and seals it. `scan-start` returns a t.me link whose QR opens the bot; the running poll binds the chat that presses Start, so no second consumer of getUpdates is opened. `chat-remove` disconnects one chat.",
    tag: "market",
    body: { schema: "TelegramAction", example: { type: "scan-start" } },
    response: { schema: "ScanOffer", description: "A scan offer, a poll result, or the updated view." },
    errors: [400, 409],
  },
  "GET /v1/market/feishu": {
    summary: "Feishu plugin status",
    description: "Installation, bot identity, bound open ids, the event and redirect URLs Feishu must call, and whether events are verified by token or by encrypt key.",
    tag: "market",
    response: ok("FeishuConnectorView"),
  },
  "PUT /v1/market/feishu": {
    summary: "Install or uninstall the Feishu plugin",
    description: "Uninstalling stops forwarding reports and refuses events; credentials and bound accounts stay on this host.",
    tag: "market",
    body: { schema: "WechatPluginInput", example: { installed: true } },
    response: ok("FeishuConnectorView"),
  },
  "POST /v1/market/feishu": {
    summary: "Configure Feishu, or bind an account by scanning",
    description: "`save-app` proves the app credentials with a tenant token and a bot lookup before saving them. `public-url` saves the address Feishu calls back on, refusing a loopback host a Feishu server could never dial. `scan-start` returns the app authorization URL; the redirect binds the open id it returns. Events are refused until a verification token or encrypt key is saved.",
    tag: "market",
    body: { schema: "FeishuAction", example: { type: "scan-start" } },
    response: { schema: "ScanOffer", description: "A scan offer, a poll result, or the updated view." },
    errors: [400, 409],
  },
  "GET /v1/market/x": {
    summary: "X plugin status",
    description: "Installation, whether an OAuth client id exists, the authorized account, the callback to register, and the scopes requested.",
    tag: "market",
    response: ok("XConnectorView"),
  },
  "PUT /v1/market/x": {
    summary: "Install or uninstall the X plugin",
    description: "Uninstalling keeps the client id and the sealed tokens; posting stops until it is installed again.",
    tag: "market",
    body: { schema: "WechatPluginInput", example: { installed: true } },
    response: ok("XConnectorView"),
  },
  "POST /v1/market/x": {
    summary: "Configure X, authorize by scanning, post or read",
    description: "`save-client` stores an OAuth 2.0 client id. `public-url` saves the origin the callback is built from, refusing loopback and plain http, because X rejects a non-https redirect URI. `scan-start` returns the PKCE consent URL; the redirect stores the tokens. `post` publishes one message and `timeline` reads the account's recent posts. DMs and mentions are not read: those need a paid API tier.",
    tag: "market",
    body: { schema: "XAction", example: { type: "scan-start" } },
    response: { schema: "ScanOffer", description: "A scan offer, a posted link, recent posts, or the updated view." },
    errors: [400, 403, 409, 429],
  },
  "POST /v1/feishu/event": {
    summary: "Feishu event webhook",
    description: "Open at the transport level because Feishu has no device token, and closed at the content level: every event must carry the configured verification token or be decryptable with the configured encrypt key, and only a bound open id may start a task. A url_verification challenge is echoed.",
    tag: "market",
    body: { schema: "FeishuAction", example: { type: "url_verification", challenge: "c" } },
    response: { description: "The challenge for a URL check, or an acknowledgement." },
    errors: [400, 403],
  },
  "GET /v1/feishu/oauth/callback": {
    summary: "Feishu scan redirect",
    description: "Where Feishu lands after the person approves on their phone. Exchanges the code, binds the open id and renders a one-line HTML page.",
    tag: "market",
    query: [
      { name: "code", schema: { type: "string" }, description: "The authorization code." },
      { name: "state", schema: { type: "string" }, description: "The nonce the scan started with." },
    ],
    response: { description: "An HTML page saying whether the account was connected.", fileTypes: ["text/html"] },
    errors: [400],
  },
  "GET /v1/x/oauth/callback": {
    summary: "X scan redirect",
    description: "Where X lands after the person approves on their phone. Exchanges the code with the PKCE verifier, stores the tokens and renders a one-line HTML page.",
    tag: "market",
    query: [
      { name: "code", schema: { type: "string" }, description: "The authorization code." },
      { name: "state", schema: { type: "string" }, description: "The nonce the scan started with." },
    ],
    response: { description: "An HTML page saying whether the account was connected.", fileTypes: ["text/html"] },
    errors: [400],
  },
  "POST /v1/market/{id}/install": {
    summary: "Install a pack",
    description: "Records a snapshot of the current catalog pack in SQLite. Later catalog edits do not change it until reinstalled. No pack code runs and no URL is fetched.",
    tag: "market",
    response: ok("MarketInstallResult"),
    errors: [404],
  },
  "POST /v1/market/{id}/remove": {
    summary: "Remove an installed pack",
    description: "Removes the installed snapshot from SQLite. A bundled pack remains in the catalog and can be installed again. A conversation keeps its pinned pack ids, so removing does not rewrite its history; later turns simply skip the missing pack.",
    tag: "market",
    response: ok("MarketRemoveResult"),
    errors: [404],
  },
  "POST /v1/market/{id}/enable": {
    summary: "Enable or disable an installed pack",
    description: "Turns pack guidance on or off for later turns. A conversation keeps the pack ids and skill choices pinned when it started; a disabled or removed pack is skipped until it is enabled again, so one conversation's change does not alter another's pins.",
    tag: "market",
    body: { schema: "MarketEnableInput", example: { enabled: true } },
    response: ok("MarketInstallResult"),
    errors: [404],
  },
  "GET /v1/templates": {
    summary: "Template versions",
    description: "The frozen prompt templates and their recorded pass counts. Read-only.",
    tag: "templates",
    response: { schema: arr(ref("TemplateRow")), description: "An array of TemplateRow." },
  },
  "GET /v1/profile": {
    summary: "Standing instructions",
    description: "The person's standing instructions sent with every task, or an empty string.",
    tag: "templates",
    response: ok("Profile", "The current profile text.", { text: "" }),
  },
  "GET /v1/memory": {
    summary: "Browse long- and short-term memory",
    description: "Returns up to 500 long notes' full text, provenance, scope, recall controls and derived chunk counts, plus each conversation's live or archived short facts, progress, told notes and rebuildable conversation state. `truncated` says when the long-note list was cut. Note files are authoritative; the FTS5 index is rebuilt when a file changes. This route only browses memory; use the correction and control routes to edit it.",
    tag: "memory",
    response: ok("MemoryView"),
  },
  "GET /v1/memory/search": {
    summary: "Recall long-term memory",
    description: "The same recall a task bundle uses. A query that names a note key or subject returns the whole note; otherwise the best content chunk is returned with the shared terms named. Local and deterministic: no model call and no network. At most five notes.",
    tag: "memory",
    query: [{ name: "q", required: true, schema: { type: "string" }, description: "Task title and goal text to recall against." }],
    response: ok("MemorySearch"),
    errors: [400],
  },
  "POST /v1/memory/inbox/{id}": {
    summary: "Review a suggested memory",
    description: "Approves a suggestion with optional edits, or discards it. Pending suggestions do not participate in recall.",
    tag: "memory",
    body: { schema: "MemoryReviewInput", example: { action: "accept", area: "research" } },
    response: ok("MemoryView"),
    errors: [400],
  },
  "POST /v1/memory/{id}/correct": {
    summary: "Correct a long-term memory",
    description: "Replaces the authoritative note body, marks it as the person's correction, re-enables recall and records the previous text in local revision history. The FTS5 index is rebuilt before the response is returned.",
    tag: "memory",
    body: { schema: "MemoryCorrectInput", example: { text: "The stability comparison included four infants." } },
    response: ok("MemoryView"),
    errors: [400, 404],
  },
  "POST /v1/memory/{id}/control": {
    summary: "Control memory recall and scope",
    description: "Changes whether a note may be recalled and whether it belongs to one project or the person-wide scope. A research/life area can be assigned separately. The note body is preserved and each change is revisioned; omitted fields stay unchanged.",
    tag: "memory",
    body: { schema: "MemoryControlInput", example: { recall: false } },
    response: ok("MemoryView"),
    errors: [400, 404],
  },
  "GET /v1/memory/{id}/revisions": {
    summary: "Read memory revision history",
    description: "Returns the recorded correction, recall, scope and area changes for one note, newest first. Historical bodies remain on the host in the note's local history file and are not fed into recall.",
    tag: "memory",
    response: ok("MemoryRevisions"),
    errors: [400, 404],
  },
  "GET /v1/watches": {
    summary: "Standing research watches",
    description: "Each watch includes a deterministic diff between its two most recent completed runs. Absence means the newest answer did not cite a URL, not that the page disappeared.",
    tag: "watches",
    response: ok("WatchList"),
  },
  "POST /v1/watches": {
    summary: "Create a watch",
    description: "Creates a standing research watch. Each firing is a fresh deep, web-capable run under a citations-plus-review contract; overlapping runs are skipped and missed slots catch up once.",
    tag: "watches",
    body: { schema: "NewWatchInput", example: { goal: "Track new single-cell clustering benchmarks", cadence: "weekly", at: "09:00", weekday: 1 } },
    response: ok("Watch"),
  },
  "GET /v1/watches/{id}/sources": {
    summary: "Cited-source memory for a watch",
    description: "Reads up to 50 recent completed answers. Counts recurring, new, absent and returning cited URLs; it does not fetch pages.",
    tag: "watches",
    response: ok("WatchSourceMemory"),
    errors: [404],
  },
  "POST /v1/watches/{id}/pause": {
    summary: "Pause a watch",
    description: "Stops future firings. A run already in flight is not cancelled and its report is still recorded.",
    tag: "watches",
    response: ok("Watch"),
    errors: [404],
  },
  "POST /v1/watches/{id}/resume": {
    summary: "Resume a watch",
    description: "Re-arms the watch at its next scheduled slot on the host clock. Slots missed while paused are skipped, not caught up; a run already in flight is not affected. Resuming a watch that is already armed changes nothing.",
    tag: "watches",
    response: ok("Watch"),
    errors: [404],
  },
  "POST /v1/watches/{id}/delivery": {
    summary: "Set watch delivery",
    description: "Telegram delivery requires the bridge allowlist and never names a chat id in the response.",
    tag: "watches",
    body: { schema: "WatchDeliveryInput", example: { delivery: "telegram" } },
    response: ok("Watch"),
    errors: [404],
  },
  "POST /v1/watches/{id}/delete": {
    summary: "Delete a watch",
    description: "Removes the watch and its delivery intent. Past runs and their reports remain in the conversation record.",
    tag: "watches",
    response: ok("Removed"),
    errors: [404],
  },
  "GET /v1/market/alarms": {
    summary: "Alarms plugin status",
    description: "Whether the optional Alarms plugin is installed and how many schedules it holds.",
    tag: "market",
    response: ok("AlarmPluginView", "The plugin state.", { installed: false, count: 0, armed: 0 }),
  },
  "PUT /v1/market/alarms": {
    summary: "Install or remove Alarms",
    description: "Installs the optional scheduler. Removing it pauses every armed alarm without deleting its settings.",
    tag: "market",
    body: { schema: "WechatPluginInput", example: { installed: true } },
    response: ok("AlarmPluginView", "The plugin state."),
  },
  "GET /v1/market/library-import": {
    summary: "Library import plugin status",
    description: "Whether the optional Zotero/EndNote import plugin is installed. Until it is, no import entry appears anywhere else.",
    tag: "market",
    response: ok("LibraryImportView", "The plugin state.", { installed: false }),
  },
  "PUT /v1/market/library-import": {
    summary: "Install or remove Library import",
    description: "Installs the bulk importer. Removing it only removes the entry point; sources already imported stay in the library.",
    tag: "market",
    body: { schema: "WechatPluginInput", example: { installed: true } },
    response: ok("LibraryImportView", "The plugin state."),
  },
  "POST /v1/library/import": {
    summary: "Import a reference-manager export",
    description: "Uploads raw bytes with the file name in `name` (`application/octet-stream`): zotero.sqlite, a Zotero JSON export, EndNote XML or RIS. The format is detected from the name and the leading bytes; the file is parsed on this host and never uploaded elsewhere. Records without a DOI or URL are skipped and duplicates merge by DOI/URL. Needs the plugin installed and a full-scope device. The body is capped at 64 MB.",
    tag: "library",
    query: [{ name: "name", required: true, schema: { type: "string" }, description: "File name, URL-encoded. Its extension and the leading bytes select the parser." }],
    body: {
      contentType: "application/octet-stream",
      description: "Raw export bytes: zotero.sqlite, Zotero JSON, EndNote XML or RIS.",
    },
    response: ok("LibraryImportResult", "Counts and up to five skip reasons.", { imported: 12, merged: 3, skipped: 1, errors: [] }),
    errors: [403, 413],
  },
  "GET /v1/alarms": {
    summary: "List alarms",
    description: "Lists the installed plugin's one-time, daily and weekly schedules in the host's timezone.",
    tag: "alarms",
    response: ok("AlarmView", "Alarms and the host timezone.", { alarms: [], timeZone: "Asia/Hong_Kong" }),
  },
  "POST /v1/alarms": {
    summary: "Create an alarm",
    description: "Creates a local-time schedule. A one-time alarm uses an exact datetime-local value; daily and weekly alarms use HH:MM and a weekday. Firing creates a fresh task.",
    tag: "alarms",
    body: { schema: "NewAlarm", example: { title: "Weekly literature review", goal: "Summarize the past week's papers in single-cell genomics.", cadence: "weekly", weekday: 1, at: "10:00", route: "explore", effort: "standard" } },
    response: ok("Alarm", "The created alarm."),
  },
  "POST /v1/alarms/{id}/pause": { summary: "Pause an alarm", description: "Stops future firings without deleting the schedule.", tag: "alarms", response: ok("Alarm", "The paused alarm.") },
  "POST /v1/alarms/{id}/resume": { summary: "Resume an alarm", description: "Arms the schedule again and computes its next local occurrence.", tag: "alarms", response: ok("Alarm", "The armed alarm.") },
  "POST /v1/alarms/{id}/delete": { summary: "Delete an alarm", description: "Permanently removes the schedule; tasks it already created remain.", tag: "alarms", response: ok(undefined, "Removed.", { removed: true }) },
  "GET /v1/mail": {
    summary: "Mailbox overview or messages",
    description: "Without an account, returns the mailbox plugin's install state, accounts and provider notes. With `account`, lists a folder or searches it (`folder`, `unread=1`, `q`, `limit`); add `uid` to read one message, or `folders=1` to list folders. Reading a message marks it read unless `peek=1`. Needs a standard or full device.",
    tag: "mail",
    response: ok("MailView", "The plugin view, a message list, a message, or a folder list.", { installed: true, accounts: [], providers: [], outlookReady: false, scans: [] }),
  },
  "POST /v1/mail": {
    summary: "Change the mailbox",
    description: "Installs or removes the optional plugin, adds, removes or tests an account, marks a message read or unread, moves it to a folder, or sends plain text. Adding an account stores an encrypted credential; sending and every other action need a full-scope device.",
    tag: "mail",
    body: { schema: "MailAction", example: { type: "install", installed: true } },
    response: ok(undefined, "The plugin view, an account, an OK marker or the sent message.", { ok: true }),
    errors: [404, 409],
  },
  "POST /v1/events": {
    summary: "The one write endpoint",
    description:
      "Says or reframes a message, routes, cancels or terminates, withdraws, edits a contract, grants trust, toggles workspace snapshots, answers a card, manages decisions, previews routing and up to three strong-clue conversation shortcuts, sets the profile or runs the keeper. A terminate is a hard stop that also clears the events, notes, timers and lease that could wake the task again; cancel stops it and keeps the record. Preview is a composer aid, not an ownership decision; say determines ownership from the complete message after sending, while an explicit destination or new-conversation choice wins. Every variant accepts an optional `id` for idempotent retries. Notify devices may only answer reversible question/approval cards; preview is read-only. The profile and keeper types, full trust, system-level irreversible cards and cmd/test/retrieval/support checks need full scope. A standard device may answer a task's operate approval. A say with attachments returns 404 for an unknown upload and 409 when a file was already claimed, is still uploading, belongs to another device, or its conversation is cancelled.",
    tag: "events",
    body: { schema: "EventRequest", example: { type: "say", text: "Summarize the latest single-cell clustering benchmarks", id: "3f1c0a1e-2b3c-4d5e-8f90-123456789abc" } },
    response: ok("EventResponse", "The action result. Shape depends on the variant."),
    errors: [404, 409],
  },
  "GET /v1/devices": {
    summary: "Paired devices",
    description: "Device records without token hashes. The loopback local actor is not a device row and cannot be listed or revoked.",
    tag: "devices",
    response: { schema: arr(ref("Device")), description: "An array of Device." },
  },
  "POST /v1/devices/code": {
    summary: "Create a pairing code",
    description: "The code is eight characters, single-use and valid for five minutes. Scope is fixed when the code is created; there is no endpoint to change it later.",
    tag: "devices",
    body: { schema: "PairCodeInput", example: { scope: "standard" } },
    response: ok("PairCode", "The code, its expiry, reachable addresses and a phone QR/link.", { code: "ABCD2345", expiresAt: 1730000300000, addresses: [], pairUrl: null, qrDataUrl: null, warning: "the host is loopback-only" }),
  },
  "POST /v1/devices/pair": {
    summary: "Redeem a pairing code",
    description: "Open route: no existing token is needed. It is still Host- and Origin-guarded. The token is returned once and stored only as a hash.",
    tag: "devices",
    body: { schema: "PairInput", example: { code: "ABCD2345", name: "phone" } },
    response: ok("PairResult"),
    errors: [400],
  },
  "GET /v1/devices/direct": {
    summary: "Check Direct Connect setup",
    description: "Returns the configured username and the daemon's direct connection addresses.",
    tag: "devices",
    response: ok("DirectConnectionInfo"),
  },
  "POST /v1/devices/direct": {
    summary: "Set Direct Connect credentials",
    description: "Stores an Argon2id password hash. Existing paired devices retain their tokens.",
    tag: "devices",
    body: { schema: "DirectLoginInput", example: { username: "researcher", password: "example password" } },
    response: ok("DirectLoginSettings"),
  },
  "POST /v1/devices/login": {
    summary: "Connect a device directly",
    description: "Exchanges Direct Connect credentials for a revocable standard device token. Relay connections use pairing codes.",
    tag: "devices",
    body: { schema: "DirectLoginInput", example: { username: "researcher", password: "example password", name: "phone" } },
    response: ok("PairResult"),
    errors: [400, 404],
  },
  "POST /v1/devices/{id}/revoke": {
    summary: "Revoke a device",
    description: "The token stops authenticating immediately and no further SSE updates are sent to streams it opened; those streams are closed. Bytes already sent cannot be recalled. Revoking an unknown id returns 400, not 404.",
    tag: "devices",
    response: ok("Device"),
    errors: [400],
  },
};

const RESPONSE_NAMES: Record<number, string> = {
  400: "BadRequest",
  401: "Unauthorized",
  403: "Forbidden",
  404: "NotFound",
  409: "Conflict",
  413: "PayloadTooLarge",
  415: "UnsupportedMediaType",
  429: "TooManyRequests",
  500: "InternalServerError",
  503: "ServiceUnavailable",
};

const schemaOf = (schema: string | Record<string, unknown>) => (typeof schema === "string" ? ref(schema) : schema);

function successResponse(spec: ResponseSpec | undefined): Record<string, unknown> {
  const response = spec ?? {};
  if (response.sse) {
    return {
      description: response.description ?? "A server-sent event stream.",
      content: { "text/event-stream": { schema: { type: "string" }, example: ': ready\n\ndata: {"type":"thread","row":{"id":1}}\n\n' } },
    };
  }
  if (response.fileTypes) {
    const content: Record<string, unknown> = {};
    for (const type of response.fileTypes) {
      content[type] = { schema: { type: "string", format: "binary" } };
    }
    if (response.schema) content["application/json"] = { schema: schemaOf(response.schema) };
    return { description: response.description ?? "A file attachment.", content };
  }
  const contentType = response.contentType ?? "application/json";
  const schema = response.schema ? schemaOf(response.schema) : { type: "object", additionalProperties: true };
  return {
    description: response.description ?? "OK",
    content: { [contentType]: { schema, ...(response.example !== undefined ? { example: response.example } : {}) } },
  };
}

function parameters(path: string, spec: OperationSpec): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (const match of path.matchAll(/\{([A-Za-z0-9_]+)\}/g)) {
    const name = match[1]!;
    out.push({
      name,
      in: "path",
      required: true,
      schema: { type: "string" },
      description: name === "id" ? "Resource id from the path. Watch ids are numeric; other ids are opaque strings." : undefined,
    });
  }
  for (const query of spec.query ?? []) {
    out.push({ name: query.name, in: "query", required: query.required === true, schema: query.schema, ...(query.description ? { description: query.description } : {}) });
  }
  for (const header of spec.header ?? []) {
    out.push({ name: header.name, in: "header", required: header.required === true, schema: header.schema, ...(header.description ? { description: header.description } : {}) });
  }
  return out;
}

function buildOperation(path: string, method: string, scope: RouteScope, spec: OperationSpec): Record<string, unknown> {
  const description = [spec.description, spec.scopeNote, SCOPE_TEXT[scope]].filter(Boolean).join("\n\n");
  const codes = new Set<number>([400, 403, ...(scope === "open" ? [] : [401]), ...(method === "GET" ? [] : [503]), ...(spec.errors ?? [])]);
  const responses: Record<string, unknown> = { "200": successResponse(spec.response) };
  for (const code of [...codes].sort((a, b) => a - b)) {
    const name = RESPONSE_NAMES[code];
    if (name) responses[String(code)] = { $ref: `#/components/responses/${name}` };
  }
  const operation: Record<string, unknown> = {
    operationId: operationId(method, path),
    summary: spec.summary,
    description,
    tags: [spec.tag],
    "x-vicbot-scope": scope,
    security: scope === "open" ? [] : SECURITY,
    responses,
  };
  const params = parameters(path, spec);
  if (params.length) operation.parameters = params;
  if (spec.body) {
    const contentType = spec.body.contentType ?? "application/json";
    const schema = spec.body.schema ? ref(spec.body.schema) : { type: "string", format: "binary" };
    operation.requestBody = {
      required: true,
      description: spec.body.description,
      content: { [contentType]: { schema, ...(spec.body.example !== undefined ? { example: spec.body.example } : {}) } },
    };
  }
  return operation;
}

const TAG_DESCRIPTIONS: Record<string, string> = {
  system: "Liveness, version, capabilities and this contract.",
  thread: "The conversation record and its live event stream.",
  tasks: "Conversations, runs, the team board and task detail.",
  research: "Sources, citations and the evidence bundle. Read from the record; not a fetch log and not entailment.",
  cards: "Questions that need a person and the person-controlled decision queue.",
  library: "Durable saved sources, one-box paper lookup, the paper inbox, DOI dedupe and BibTeX/RIS export.",
  attachments: "Local files and FTS5 search. File content is untrusted person input, never evidence.",
  market: "Declarative domain packs: personas, skills, reading and tool links. No pack runs code.",
  watches: "Standing research runs and their cited-source history.",
  events: "The single write endpoint for messages, answers, decisions and control actions.",
  devices: "Pairing, scopes and revocation. Tokens are shown once and stored hashed.",
  templates: "Frozen prompt templates and the person's standing instructions.",
  memory: "Personal memory: browsing, exact recall, corrections, scope and recall controls, and local revision history.",
  usage: "Recorded spend. Missing or unreported cost is labeled, never treated as zero.",
  browser: "The daemon-held browser: per-task sessions, a per-run grant and public-URL policy.",
  harness: "Installed execution engines, enable/disable state, reloads and per-worker route/effort preferences.",
};

function components(): Record<string, unknown> {
  const responses: Record<string, unknown> = {};
  const descriptions: Record<number, string> = {
    400: "Request validation or handler error.",
    401: "No valid device token (and not the trusted loopback machine actor).",
    403: "Bad Host or Origin (plain text), or the device scope is insufficient (JSON).",
    404: "The referenced resource does not exist.",
    409: "The file or attachment is already claimed, the conversation is cancelled or over its file cap, or the store is full.",
    413: "The file or request exceeds a size cap.",
    415: "The file type is not accepted, or a PDF/text file failed its content check.",
    429: "Another upload is in progress; one active upload and one waiter are allowed.",
    500: "The daemon could not read or write a required local store.",
    503: "The daemon is shutting down and this is a non-GET request.",
  };
  for (const [code, name] of Object.entries(RESPONSE_NAMES)) {
    const status = Number(code);
    const content: Record<string, unknown> = { "application/json": { schema: ref("Error") } };
    if (status === 403) content["text/plain"] = { schema: { type: "string" }, example: "Bad host" };
    responses[name] = { description: descriptions[status], content };
  }
  return {
    securitySchemes: {
      bearerAuth: {
        type: "http",
        scheme: "bearer",
        bearerFormat: "vb_…",
        description: "Preferred. `Authorization: Bearer vb_…`. The scheme text and space are case-sensitive. The token is compared by SHA-256 hash.",
      },
      queryToken: {
        type: "apiKey",
        in: "query",
        name: "token",
        description: "Fallback for EventSource, which cannot set headers. Works on every guarded route. If both are present, the Authorization header wins.",
      },
    },
    responses,
    schemas,
  };
}

/** Build the OpenAPI 3.1 document for the daemon's current route table. */
export function openApiDocument(routeMap: Record<string, unknown>): Record<string, unknown> {
  const descriptors = describeRoutes(routeMap);
  const paths: Record<string, Record<string, unknown>> = {};
  const missing: string[] = [];
  for (const descriptor of descriptors) {
    const path = openApiPath(descriptor.path);
    const key = `${descriptor.method} ${path}`;
    const spec = OPERATIONS[key];
    if (!spec) {
      missing.push(key);
      continue;
    }
    paths[path] ??= {};
    paths[path]![descriptor.method.toLowerCase()] = buildOperation(path, descriptor.method, descriptor.scope, spec);
  }
  if (missing.length) throw new Error(`OpenAPI is missing operation metadata for: ${missing.join(", ")}`);
  return {
    openapi: "3.1.0",
    info: {
      title: "VicBot daemon API",
      version: VERSION,
      summary: "The HTTP contract for a local-first personal agent daemon.",
      description: [
        "VicBot is one daemon serving the web shell, `/v1` JSON and SSE. It is local-first: it binds loopback by default, has no multi-tenant accounts, and has no built-in TLS.",
        "**Base URL.** `http://<host>:<port>` with `VICBOT_HOST` and `VICBOT_PORT`; defaults are 127.0.0.1:7420.",
        "**Authentication.** A loopback request with an exact loopback Host and `VICBOT_LOCAL_TRUST` not `0` is the full-scope device `local` and needs no token. Other clients redeem a pairing code and send `Authorization: Bearer vb_…` (or `?token=` where headers are impossible).",
        "**Scopes.** `full` includes `standard`, which includes `notify`. Each operation carries `x-vicbot-scope` with the minimum scope. A notify device can read and answer question/approval cards; it cannot write anything else.",
        "**Errors.** api handlers return `{error}` JSON with the listed status. A bad Host or Origin is plain text and is rejected before authentication. Unknown paths are plain-text `Not found` and are not part of this contract.",
        "**Compatibility.** `/v1` fields are additive: clients must ignore unknown object fields. Removing a field or changing its meaning requires a new path prefix. The evidence bundle carries its own `format` version. OpenAPI is generated from the live route table; `tests/api-contract.test.ts` fails on route/scope drift.",
        "**Not provided.** No CORS headers, no WebSocket, no built-in TLS, no per-conversation ACL (paired devices see all conversations), no Range or multipart handling at the application layer.",
      ].join("\n\n"),
      license: { name: "MIT" },
    },
    servers: [
      {
        url: "http://{host}:{port}",
        description: "The daemon. Use the host and port it was started with; the default is loopback.",
        variables: { host: { default: "127.0.0.1" }, port: { default: String(PORT) } },
      },
    ],
    tags: Object.entries(TAG_DESCRIPTIONS).map(([name, description]) => ({ name, description })),
    paths,
    components: components(),
    "x-vicbot-contract": "tests/api-contract.test.ts",
  };
}
