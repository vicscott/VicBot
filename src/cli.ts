#!/usr/bin/env bun
import { chmodSync, closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { ATTACHMENTS } from "./attachments";
import { base, daemonIsLocal } from "./cli-url";
import { dailyCapLines } from "./usage-format";
import { VERSION } from "./config";
import { applyOutboundProxy } from "./outbound";
import type { ArticleDetail, ArticleRecovery, ArticleUnderstanding, Card, CitationView, HandoffSheet, LibraryView, MarketEntry, MarketPack, MarketView, MemorySearchView, MemoryView, PairingOffer, PaperCandidate, PaperLookupParsed, PaperLookupResult, SavedSource, SearchSnippetPart, SearchView, SnapshotRef, SourcesView, SystemView, Task, TemplateRow, UsageView, Watch, WatchSourceMemory, WatchView } from "./types";
import type { RestorePreview } from "./engine/restore";
import type { ResearchDigestGeneration, ResearchDigestPreview, ResearchDigestSubscriptionView } from "./answer/research-digest";

const TOKEN = process.env.VICBOT_TOKEN;

/** File installs happen on this machine; a remote VICBOT_URL means the daemon is elsewhere. */
function localOnly(command: string): void {
  // Fail closed: base() rejects a malformed URL, and only a loopback daemon is this machine.
  const url = base();
  if (daemonIsLocal(url)) return;
  throw new Error(`vic harness ${command} changes files on this machine, but VICBOT_URL points at ${new URL(url).hostname}; run it on the daemon host`);
}

/**
 * Research digests are a local feature: they read this host's personal record and write this host's
 * database. A remote VICBOT_URL or an explicit local-trust opt-out must fail closed rather than act
 * on a database the person did not mean to use.
 */
function localDigestOnly(): void {
  const url = base();
  if (!daemonIsLocal(url)) {
    throw new Error(`research digests are local-only, but VICBOT_URL points at ${new URL(url).hostname}; run this on the daemon host`);
  }
  if (process.env.VICBOT_LOCAL_TRUST === "0") {
    throw new Error("local trust is disabled (VICBOT_LOCAL_TRUST=0); enable it on this host before authorizing research digests");
  }
}

async function digestAccess(project: string | null = null, contextTask: string | null = null) {
  localDigestOnly();
  const { grantForContext, grantForTask } = await import("./context/scope");
  const { personalScope } = await import("./recent-topic");
  const { historyAccess } = await import("./answer/access");
  let grant = grantForContext(null, "full");
  let here: Task | null = null;
  if (project) {
    const { db } = await import("./store");
    const candidates = db().rootTasks()
      .filter((task) => task.status !== "cancelled" && !task.meta.mergedInto && (task.meta.project ?? "").trim() === project)
      .sort((left, right) => left.createdAt - right.createdAt || left.id.localeCompare(right.id));
    const task = contextTask ? db().task(contextTask) : candidates[0];
    if (!task || task.status === "cancelled" || task.meta.mergedInto || (task.meta.project ?? "").trim() !== project) {
      throw new Error(`no readable project conversation named "${project}" on this host`);
    }
    here = task;
    // The project scope comes from an existing project conversation. The local CLI is the acting
    // device; the permission digest itself does not include the device. Personal scope is removed
    // so a project digest cannot widen into the person's private notes.
    const taskGrant = grantForTask(task, "full");
    grant = {
      ...taskGrant,
      device: "local",
      scopes: taskGrant.scopes.filter((scope) => scope !== personalScope(taskGrant.userId)),
    };
  }
  // The same two-axis rule the answer path uses: the grant decides the scope, and this channel's
  // task visibility decides which conversation rows may be read. A project digest sees only that
  // project's root conversations; a personal digest sees the general conversation, not every project.
  const { allowed } = historyAccess(here, { device: grant.device, scope: "full" });
  return { grant, actor: { device: grant.device }, allowTask: allowed, trustedLocal: true };
}

function digestId(raw: string | undefined): number {
  const id = Number(raw);
  if (!Number.isInteger(id) || id <= 0) throw new Error("a digest subscription id is required");
  return id;
}

/**
 * Resolve project subscriptions under the project conversation grant they were created from.
 * The host grant is the right reader for personal subscriptions and management metadata, but it
 * does not hold the project scope, so using it alone would report a healthy project digest as stale.
 */
async function digestViews(access: Awaited<ReturnType<typeof digestAccess>>): Promise<ResearchDigestSubscriptionView[]> {
  const { listResearchDigests } = await import("./answer/research-digest");
  const views = listResearchDigests(access);
  const resolved: ResearchDigestSubscriptionView[] = [];
  for (const view of views) {
    if (!view.subscription.project) {
      resolved.push(view);
      continue;
    }
    try {
      const projectAccess = await digestAccess(view.subscription.project, view.subscription.contextTask);
      const current = listResearchDigests(projectAccess).find((candidate) => candidate.subscription.id === view.subscription.id);
      resolved.push(current ?? view);
    } catch {
      resolved.push({
        ...view,
        authorization: { state: "changed", reason: "the project conversation is no longer readable" },
        due: false,
        lastDigest: null,
      });
    }
  }
  return resolved;
}

function digestPeriod(raw: string | undefined): "weekly" | "monthly" {
  if (raw === "weekly" || raw === "monthly") return raw;
  throw new Error("usage: vic digest <preview|subscribe> <weekly|monthly> [--at 09:00] [--weekday mon|--day 1] [--project id] [--zh] [--authorize <digest>]");
}

function printDigestPreview(preview: ResearchDigestPreview): void {
  console.log(`period    ${preview.period}`);
  console.log(`schedule  ${preview.summary}`);
  console.log(`project   ${preview.project ?? "personal records"}`);
  console.log(`device    ${preview.device}`);
  console.log(`grant     revision ${preview.grantRevision} · memory ${preview.memoryEpoch}`);
  console.log(`next      ${new Date(preview.nextAt).toLocaleString()}`);
  console.log(`authorization ${preview.authorization}`);
}

function printDigestView(view: ResearchDigestSubscriptionView): void {
  const subscription = view.subscription;
  const stale = subscription.status !== "revoked" && view.authorization.state !== "current" && view.authorization.state !== "paused";
  const state = subscription.status === "revoked"
    ? "revoked"
    : subscription.status === "paused"
      ? stale ? "paused*" : "paused"
      : stale ? "armed*" : "armed";
  const cadence = subscription.period === "weekly"
    ? `${["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][subscription.weekday ?? 1]} ${atText(subscription.atMinute)}`
    : `day ${subscription.monthDay} ${atText(subscription.atMinute)}`;
  const project = subscription.project ? `project ${subscription.project}` : "personal";
  console.log(`${subscription.id}  ${state.padEnd(7)} ${subscription.period.padEnd(7)} ${cadence.padEnd(12)} ${project}${view.due ? " · due" : ""}`);
  const next = subscription.status === "revoked" ? "next —" : `next ${new Date(subscription.nextAt).toLocaleString()}`;
  if (view.lastDigest) {
    const digest = view.lastDigest;
    console.log(`    ${next} · last digest #${digest.id} · ${new Date(digest.periodStart).toLocaleDateString()} → ${new Date(digest.periodEnd).toLocaleDateString()} · ${digest.counts.facts} fact(s) · ${digest.counts.items} item(s)`);
  } else {
    const digestLabel = subscription.lastDigestId
      ? `last digest body withheld (authorization not current; ${view.authorization.state})`
      : "no digest yet";
    console.log(`    ${next} · ${digestLabel}`);
  }
  if (view.authorization.state !== "current" && view.authorization.reason) console.log(`    ${view.authorization.reason}`);
  if (subscription.lastNote) console.log(`    ${subscription.lastNote}`);
}

function bytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KiB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MiB`;
}

const HELP = `vicbot — VicBot（也可用 vic）

  vicbot start                       后台启动 VicBot
  vicbot status [--json]             查看运行状态
  vicbot stop                        安全停止后台服务
  vicbot help                        查看命令帮助
  vic serve                          start the server and the web UI
  vic doctor [--json] [--out file]   read-only preflight: daemon, auth, harness, data, lock, logs, service
  vic isolation [--json]             the OS boundary this host enforces for workers: backend,
                                     self-test, and what each task policy would be narrowed to
  vic run <text> [--route r] [--effort e] [--cwd dir] [--snapshot|--no-snapshot] [--attach file] [--wait]
  vic say <text> [--task id] [--new] [--interrupt] [--snapshot|--no-snapshot] [--attach file]
                                     talk to the host (framed into a conversation), to a task, or start a new one
  --attach <file>                    upload a local PDF, Markdown, text, CSV or JSON file with the
                                     message; repeat up to 10. The bytes go to the daemon's file store.
  vic reframe <message id> new|<task>         move a message to a new or another conversation
  vic ls                             list tasks
  vic show <id>                      a task with its runs, checks and notes
  vic handoff <id> [--json]          deterministic handoff page: decisions, checks, artifacts, remaining work
  vic snapshots <id> [--run id] [--json]
                                     workspace captures and what changed after each run
  vic restore <id> --run <run id> --preview [--json]
                                     read-only plan for restoring a capture; writes nothing
  vic snapshot <id> on|off           capture this task's folder before future worker runs
  vic status [--json]                daemon health, storage, queue counts and harness state
  vic usage [--json]                 recorded spend, with missing or rejected usage called out
  vic sources <id>                   source URLs in the conversation, including harness-reported fetches
  vic citations <id>                 claim sentences and whether each carries a citation
  vic goals [list|history ID|apply FILE]  inspect or manage local long-running objectives
  vic followup [off|low|standard|high]  view or set in-app proactive updates
  vic followup due <task> <ISO-date|clear>  set a deadline
  vic followup snooze <hours> | ego on|off  pause updates or authorize read-only browser fallback
  vic watch ls                       standing research checks and their next run
  vic watch add <question> --daily|--weekly [--at 09:00] [--weekday mon] [--telegram]
  vic watch sources <id>             cited-source memory across recent completed runs
  vic watch pause|resume|telegram|rm <id>
  vic digest ls [--json]             local research digests; off until a local subscription exists
  vic digest preview <weekly|monthly> [--at 09:00] [--weekday mon|--day 1] [--project id] [--zh] [--json]
                                     show the exact subscription and its authorization digest
  vic digest subscribe <weekly|monthly> ... --authorize <digest>
                                     create one local subscription after confirming the preview
  vic digest show <id> [--json]       one subscription, its recent local digests and record locators
  vic digest generate <id> [--json]   build a digest now from the current grant; unchanged input is deduped
  vic digest pause|resume|revoke <id> pause reminders, resume after rechecking, or revoke permanently
  vic library ls [query] [--tag tag]   saved sources, with provenance and retrieval status
  vic library find <DOI|title|author|topic|keywords|URL> [--add N]
                                     parse one box; show exact match or up to 3 candidates
  vic library import-zotero <zotero.sqlite|export.json>
  vic library import-endnote <export.xml|export.ris>
  vic library add <url> [--title t] [--note n] [--tag tag] [--task id]
                                     [--authors "A; B"] [--year y] [--venue v] [--doi d]
  vic library rm <id>
  vic library check <id>             fetch once with the guarded fetcher; stores status, not the page
  vic library article <id>          saved article metadata, evidence, candidates and understanding
  vic library understand <id>       start/reuse article content understanding (--effort e; --force to rerun)
  vic library export [--format bibtex|ris] [--out file]
  vic paper <post> [--cwd dir] [--effort e] [--save-only] [--read]
                                     forward a post with a paper link: save it, recall related
                                     records and notes, and start a briefing (--save-only: no task)
  vic social collect <paste|link> [--pick 1,2] [--note n] [--tag t]
                                     save the X posts and Xiaohongshu notes a forwarded message carries
  vic social x read|save <link|id>   read one X post (saves nothing), or save it with its author
                                     and original link; the same post always lands on one row
  vic social x timeline [--limit n]  your recent posts, for an explicit pick
  vic social x reply <link|id> --text t [--confirm CODE]
                                     plan a reply and show its target; only --confirm sends it
  vic social xhs save|read <link|paste>
                                     save a shared Xiaohongshu note; read also asks the
                                     independent reader for the page (save never does)
  vic market ls [query] [--discipline d]  domain packs: bots, skills, reading and tool links
  vic market show <id> | install <id> | rm <id> | enable|disable <id>
  vic market check <dir|pack.json>   validate a local pack without installing it
  vic market dirs                    where packs are read from
  vic export <id> [--out file] [--format md|json|html|bibtex|ris]
                                     the evidence bundle or its bibliography; writes the server's canonical form
  vic cancel <id>                    stop a task
  vic terminate <id>                 force-stop a task and clear the events that could restart it
  vic route <text>                   preview the router's decision
  vic answer <card> [option] [--text t]
  vic cards                          open cards
  vic search <query> [--limit n]     search conversations and messages on this host
  vic pair [--scope full|standard|notify]    make a one-time pairing code
  vic harness list                   installed harnesses and the route mapping
  vic harness dirs                   where harness manifests are read from
  vic harness init <dir> [--id id] [--name name] [--lang bun|python]
                                     create a starter stdio plugin; never overwrites
  vic harness add <dir|manifest.json> [--yes] [--force]
                                     install a stdio plugin locally; validates, then copies
  vic harness remove <id> [--yes]    archive an installed plugin (built-ins cannot be removed)
  vic harness check <dir|id> [--no-run] [--timeout ms] [--json]
                                     conformance-check a stdio plugin; runs its code
  vic harness reload                 re-scan manifests and re-probe; full scope; runs plugin code
  vic harness disable|enable <id>    stop or resume loading a harness (built-ins too); full scope
  vic update [check|apply|install] [--json] [--allow-unverified]
                                     check GitHub; apply fast-forwards a checkout and restarts;
                                     install downloads the published release, verifies it and
                                     replaces this program (or opens the OS installer)
  vic feedback <text>                send feedback to the maintainer
  vic telemetry [status|on|off|preview] [--json]
                                     anonymous daily usage statistics; off until you agree
  vic browser                        daemon-held browser sessions
  vic browser <task> on|off          enable or disable visible Ego-Lite browsing
                                     enable the browser for a task (trust decides act vs read)
  vic browser <task> <command> ...   drive that task's browser: open/snapshot/click/fill/press/
                                     select/wait/back/reload/screenshot/switch/status/close
  vic plugins catalog [--json]        local VicBot and Pi plugins and skills
  vic plugins list [--json]          installed plugins, configured sources and read-only actions
  vic plugins resolve "<text>"       which plugin/source matches this request, or what is missing
  vic plugins run <id> <action> ...  a bounded read-only plugin action; writes are person-only
  vic plugins source add telegram <url>
                                     store a public channel the person explicitly supplied
  vic pro list|enable|disable <id>   opt-in local professional tools (latex, conference, documents)
  vic pro latex inspect|compile|edit ...  safe LaTeX paths, no shell escape, useful diagnostics
  vic pro conference schedule|export ...  preferences, walking time, conflicts and an .ics calendar
  vic pro documents citations|compare ...  citation validation and document version comparison
  vic mail status|install|accounts|add|list|read|send ...  optional mailbox plugin (QQ, Gmail, Outlook)
  vic outlook status|login|logout     Microsoft 365 / Outlook connector
  vic outlook mail list|search|folders|read|mark|move|archive|send ...
  vic outlook calendar list|add ...    calendar window and new events; see: vic outlook help
  vicbot wecom-kf pair|status|unbind  微信客服扫码绑定、查看状态、解绑
  vic service print [--platform linux|macos|windows] [--out file]
                                     print a service unit/plist/task; registers nothing
  vic service install [--platform p] [--out file] [--yes] [--force-platform]
                                     write the definition and register it with this host's manager
  vic service status [--platform p] [--out file] [--force-platform]
                                     report installed, running, stopped or unknown; changes nothing
  vic service uninstall [--platform p] [--out file] [--yes] [--force-platform]
                                     unregister and remove only the generated definition
  vic version                        version and runtime
  vic templates                      template versions, hashes and pass rates
  vic templates reseed <role>        freeze templates/<role>.md as a new generation
  vic profile [text]                 show or set what every task knows about you
  vic memory [query]                 long-term memory index, or the exact recall for a query
  vic memory forget <kind> <id>      preview a permanent forget; add --confirm <digest> to execute
  vic keeper                         run the keeper now

  VICBOT_URL and VICBOT_TOKEN point the CLI at a remote server.`;

/** Turn `vic browser <task> <command> ...` into the daemon's action body. */
function browserBody(action: string, args: string[]): Record<string, unknown> {
  switch (action) {
    case "open":
      return { url: args[0] ?? "" };
    case "click":
      return { ref: args[0] ?? "" };
    case "fill":
      return { ref: args[0] ?? "", text: args.slice(1).join(" ") };
    case "select":
      return { ref: args[0] ?? "", value: args.slice(1).join(" ") };
    case "press":
      return args[1] ? { key: args[0], ref: args[1] } : { key: args[0] ?? "" };
    case "wait":
      return args[1] ? { ms: Number(args[0]), text: args.slice(1).join(" ") } : { ms: Number(args[0]) };
    case "screenshot":
      return { name: args.find((a) => a !== "--full"), fullPage: args.includes("--full") };
    case "switch":
      return { index: Number(args[0]) };
    default:
      return {};
  }
}

async function call<T>(path: string, payload?: unknown, method = payload === undefined ? "GET" : "POST", url = base()): Promise<T> {
  const headers: Record<string, string> = {};
  if (TOKEN) headers.authorization = `Bearer ${TOKEN}`;
  if (payload !== undefined) headers["content-type"] = "application/json";
  let res: Response;
  try {
    res = await fetch(url + path, { method, headers, body: payload === undefined ? undefined : JSON.stringify(payload) });
  } catch {
    throw new Error(`cannot reach VicBot at ${url}. Start it with: vicbot start`);
  }
  const text = await res.text();
  let data = {} as T & { error?: string };
  if (text) {
    try {
      data = JSON.parse(text) as T & { error?: string };
    } catch {
      if (!res.ok) throw new Error(text.trim().slice(0, 200) || res.statusText);
      throw new Error(`VicBot returned a non-JSON response from ${path}`);
    }
  }
  if (!res.ok) throw new Error(data.error ?? res.statusText);
  return data;
}

/** For endpoints that return text rather than JSON, such as the Markdown evidence export. */
async function raw(path: string): Promise<string> {
  const headers: Record<string, string> = {};
  if (TOKEN) headers.authorization = `Bearer ${TOKEN}`;
  const url = base();
  let res: Response;
  try {
    res = await fetch(url + path, { headers });
  } catch {
    throw new Error(`cannot reach VicBot at ${url}. Start it with: vic serve`);
  }
  const text = await res.text();
  if (!res.ok) {
    let message = text.trim().slice(0, 200) || res.statusText;
    try {
      message = (JSON.parse(text) as { error?: string }).error ?? message;
    } catch {}
    throw new Error(message);
  }
  return text;
}

const event = <T>(payload: Record<string, unknown>) => call<T>("/v1/events", { id: crypto.randomUUID(), ...payload });

const TEXT_ATTACHMENT = new Set([".md", ".markdown", ".txt", ".csv", ".json"]);

/** A file that passed preflight. The identity lets the later read prove it opened the same file. */
interface Preflighted {
  path: string;
  name: string;
  size: number;
  dev: number;
  ino: number;
}

/** Check every file before uploading any: type, regular file, size and (for a PDF) its header. */
function preflightAttachment(file: string): Preflighted {
  const path = resolve(file);
  let info;
  try {
    info = statSync(path);
  } catch (err) {
    throw new Error(`cannot read ${file}: ${(err as Error).message}`);
  }
  if (!info.isFile()) throw new Error(`${file} is not a regular file`);
  if (info.size === 0) throw new Error(`${file} is empty`);
  const ext = extname(path).toLowerCase();
  const text = TEXT_ATTACHMENT.has(ext);
  if (!text && ext !== ".pdf") {
    throw new Error(`${file}: unsupported file type${ext ? ` ${ext}` : ""}; use PDF, Markdown, text, CSV or JSON`);
  }
  const limit = text ? ATTACHMENTS.maxTextBytes : ATTACHMENTS.maxFileBytes;
  if (info.size > limit) throw new Error(`${file} is larger than ${Math.floor(limit / 1024 / 1024)} MiB`);
  if (!text) {
    // The header open is the same race: a path swapped for a FIFO between stat and open must not
    // block, and the descriptor must still be the regular file that was measured.
    const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      const opened = fstatSync(fd);
      if (!opened.isFile() || opened.dev !== info.dev || opened.ino !== info.ino || opened.size !== info.size) {
        throw new Error(`${file} changed while it was being checked; nothing was uploaded`);
      }
      const head = Buffer.alloc(5);
      const read = readSync(fd, head, 0, 5, 0);
      if (read < 5 || head.toString("latin1") !== "%PDF-") throw new Error(`${file} does not start with %PDF-`);
    } finally {
      closeSync(fd);
    }
  }
  return { path, name: basename(path), size: info.size, dev: info.dev, ino: info.ino };
}

/**
 * Open the file that passed preflight without blocking on a replaced special file, then prove the
 * descriptor is the same regular file with the same size before reading exactly those bytes. A FIFO,
 * device, replacement inode or resized file is refused instead of being read whole or in part.
 */
function readPreflighted(file: Preflighted): Uint8Array<ArrayBuffer> {
  const fd = openSync(file.path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd);
    if (!info.isFile()) throw new Error(`${file.path} is no longer a regular file`);
    if (info.dev !== file.dev || info.ino !== file.ino || info.size !== file.size) {
      throw new Error(`${file.path} changed after it was checked; nothing was uploaded from it`);
    }
    const out = new Uint8Array(file.size);
    let at = 0;
    while (at < file.size) {
      const n = readSync(fd, out, at, file.size - at, at);
      if (n <= 0) break;
      at += n;
    }
    if (at !== file.size) throw new Error(`${file.path} became shorter while it was being read; nothing was uploaded from it`);
    return out;
  } finally {
    closeSync(fd);
  }
}

/** A message that carried files has two failure modes the plain commands do not have. */
function attachSendError(err: unknown, ids: string[]): Error {
  const message = (err as Error).message;
  const list = ids.join(", ");
  // A lost connection and a 2xx whose body cannot be parsed both leave delivery unknown: the
  // daemon may have committed the message before the client failed to read the answer.
  const uncertain = message.startsWith("cannot reach") || message.includes("non-JSON response");
  if (uncertain) {
    return new Error(`${message}\nThe files were uploaded (${list}), but the message may or may not have reached the daemon. Check the conversation before sending again; nothing is retried automatically.`);
  }
  return new Error(`${message}\nThe files were uploaded (${list}) but the message was rejected; they remain in the daemon's file store.`);
}

/** Upload one file to the daemon; redirects are refused so credentials and bytes stay on this host. */
async function uploadAttachment(file: Preflighted): Promise<string> {
  const headers: Record<string, string> = {
    "content-type": "application/octet-stream",
    "x-vicbot-name": file.name,
  };
  if (TOKEN) headers.authorization = `Bearer ${TOKEN}`;
  const url = base();
  let res: Response;
  try {
    res = await fetch(`${url}/v1/attachments`, { method: "POST", headers, body: new Blob([readPreflighted(file)]), redirect: "error" });
  } catch (err) {
    throw new Error(`cannot upload to VicBot at ${url}: ${(err as Error).message}`);
  }
  const text = await res.text();
  let data: { attachment?: { id?: string }; error?: string } = {};
  if (text) {
    try {
      data = JSON.parse(text) as typeof data;
    } catch {
      if (!res.ok) throw new Error(text.trim().slice(0, 200) || res.statusText);
      throw new Error("VicBot returned a non-JSON response from /v1/attachments");
    }
  }
  if (!res.ok) throw new Error(data.error ?? res.statusText);
  if (!data.attachment?.id) throw new Error("VicBot did not return an attachment id");
  return data.attachment.id;
}

/**
 * Preflight every file, then upload in order. A failure sends no message and leaves the files that
 * already uploaded in the store; uploads are not idempotent, so nothing is retried or deleted
 * automatically. Their ids are printed so they can be removed deliberately from Files.
 */
async function uploadAttachments(files: string[]): Promise<string[]> {
  if (!files.length) return [];
  if (files.length > ATTACHMENTS.maxFilesPerMessage) throw new Error(`at most ${ATTACHMENTS.maxFilesPerMessage} files per message`);
  const ready = files.map(preflightAttachment);
  const ids: string[] = [];
  for (const file of ready) {
    try {
      ids.push(await uploadAttachment(file));
    } catch (err) {
      const kept = ids.length ? ` Uploaded before the failure: ${ids.join(", ")}; no message was sent, and these stay in the daemon's file store until removed from Files.` : " No message was sent.";
      throw new Error(`${(err as Error).message}${kept}`);
    }
  }
  return ids;
}


interface HarnessInfo {
  id: string;
  name: string;
  available: boolean;
  probeAvailable?: boolean;
  version: string | null;
  problem: string | null;
  health?: { state: string; failures: number; problem: string | null; retryAt: number | null; retryInMs: number };
  routes: string[];
  roles: string[];
}

interface HarnessMeta {
  harness?: HarnessInfo[];
  harnesses?: HarnessInfo[];
  mapping: Record<string, string | null>;
}

function printHarnessMeta(m: HarnessMeta): void {
  const list = m.harness ?? m.harnesses ?? [];
  for (const h of list) {
    const health = h.health && h.health.state !== "ok" ? h.health : null;
    const mark = !h.available ? "✗" : health ? "!" : "✓";
    const note = h.problem ? ` — ${h.problem}` : "";
    const label = health?.state === "blocked" ? "paused" : health?.state === "trial" ? "ready to retry" : health?.state;
    const healthNote = health
      ? ` — ${label} after ${health.failures} start failure${health.failures === 1 ? "" : "s"}: ${health.problem ?? "unknown"}${health.state === "blocked" ? ` (retry in ${Math.max(1, Math.ceil(health.retryInMs / 1000))}s or reload)` : ""}`
      : "";
    console.log(`${mark} ${h.id.padEnd(6)} ${h.version ?? ""}${note}${healthNote}`);
  }
  console.log("\nroute/effort → harness");
  for (const [k, v] of Object.entries(m.mapping)) console.log(`  ${k.padEnd(18)} ${v ?? "(none)"}`);
}

function printMarketEntry(e: MarketEntry): void {
  const state = e.installed ? (e.installed.enabled ? "installed · enabled" : "installed · disabled") : "not installed";
  const update = e.updateAvailable ? ` · update: catalog has v${e.pack.version}` : "";
  const gone = e.availableInCatalog ? "" : " · no longer in the catalog";
  console.log(`${e.installed ? "●" : "○"} ${e.pack.name}  ${e.pack.id} v${e.installed?.pack.version ?? e.pack.version}  [${state}]${update}${gone}`);
  console.log(`  ${e.pack.discipline} · ${e.pack.skills.length} skills · ${e.origin}`);
  console.log(`  ${e.pack.summary}`);
}

function printMarketPack(pack: MarketPack): void {
  console.log(`${pack.name}  ${pack.id} v${pack.version}`);
  console.log(`${pack.discipline} · tags: ${pack.tags.join(", ")}`);
  console.log(`\n${pack.summary}`);
  console.log(`\nWorking as a ${pack.persona.title}:`);
  for (const g of pack.persona.guidance) console.log(`  - ${g}`);
  for (const skill of pack.skills) {
    console.log(`\nSkill: ${skill.name} (${skill.id})`);
    console.log(`  When: ${skill.when}`);
    skill.steps.forEach((step, i) => console.log(`  ${i + 1}. ${step}`));
    if (skill.guardrails.length) console.log(`  Guardrails: ${skill.guardrails.join(" ")}`);
  }
  if (pack.sources.length) {
    console.log("\nReading (not evidence):");
    for (const src of pack.sources) console.log(`  - ${src.title} — ${src.url}\n    ${src.why}`);
  }
  if (pack.tools.length) {
    console.log("\nTooling:");
    for (const t of pack.tools) console.log(`  - ${t.name} (${t.kind})${t.url ? ` — ${t.url}` : ""}\n    ${t.note}`);
  }
  if (pack.cautions.length) {
    console.log("\nCautions:");
    for (const c of pack.cautions) console.log(`  - ${c}`);
  }
}

function line(t: Task): string {
  const tokens = t.inputTokens ? ` · ${Math.round((t.cacheRead / t.inputTokens) * 100)}% cached` : "";
  return `${t.id}  ${t.status.padEnd(16)} ${(t.route ?? "-").padEnd(8)} ${t.effort.padEnd(9)} ${(t.harness ?? "-").padEnd(6)} ${t.title}${tokens}`;
}

function printChanges(changes: SnapshotRef["changes"]): void {
  if (!changes) return console.log("  changes: not recorded for this run");
  const flags = [changes.complete ? null : `incomplete: ${changes.reason ?? "the folder could not be fully scanned"}`, changes.truncated ? "path list truncated" : null].filter(Boolean);
  console.log(`  changes since capture: +${changes.added} ~${changes.modified} -${changes.deleted}${flags.length ? ` (${flags.join("; ")})` : ""}`);
  for (const c of changes.paths.slice(0, 20)) console.log(`    ${c.kind === "added" ? "+" : c.kind === "deleted" ? "-" : "~"} ${c.path}${c.detail ? ` · ${c.detail}` : ""}`);
  if (changes.paths.length > 20) console.log(`    … ${changes.paths.length - 20} more (path list capped)`);
}

async function wait(id: string): Promise<Task> {
  const final = ["done", "blocked", "failed", "cancelled", "waiting_input", "needs_route"];
  for (;;) {
    const { task } = await call<{ task: Task }>(`/v1/tasks/${id}`);
    if (final.includes(task.status)) return task;
    await Bun.sleep(1500);
  }
}

const WEEK = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const atText = (m: number) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
const cadenceText = (w: Watch) => (w.cadence === "weekly" ? `weekly ${WEEK[w.weekday ?? 0]} ${atText(w.atMinute)}` : `daily ${atText(w.atMinute)}`);

function printWatch(w: Watch & Partial<Pick<WatchView, "change">>): void {
  const next = w.status === "paused" ? "paused" : `next ${new Date(w.nextAt).toLocaleString()}`;
  const last = w.lastTaskId ? ` · last #${w.lastTaskId}` : "";
  const delivery = w.delivery === "telegram" ? " · telegram" : "";
  const change = w.change ? `\n    diff: ${w.change.summary}` : "";
  const note = w.lastNote ? `\n    ${w.lastNote}` : "";
  console.log(`${w.id}  ${w.status.padEnd(6)} ${cadenceText(w).padEnd(18)} ${next}${last}${delivery}\n    ${w.goal}${change}${note}`);
}

function printSavedSource(item: SavedSource): void {
  const status = item.status === "unchecked" ? "not checked" : `${item.status}${item.httpStatus !== null ? ` ${item.httpStatus}` : ""}`;
  console.log(`${item.id}  ${status.padEnd(14)} ${item.title ?? item.url}`);
  console.log(`  ${item.url}`);
  const citation = [
    item.authors?.length ? `${item.authors.slice(0, 3).join(", ")}${item.authors.length > 3 ? " et al." : ""}` : null,
    item.year ? String(item.year) : null,
    item.venue,
    item.doi ? `doi:${item.doi}` : null,
  ].filter(Boolean);
  if (citation.length) console.log(`  ${citation.join(" · ")}`);
  if (item.articleMetadata) {
    const article = [
      item.articleMetadata.accountName ? `公众号 ${item.articleMetadata.accountName}` : null,
      item.articleMetadata.author ? `作者 ${item.articleMetadata.author}` : null,
      item.articleMetadata.publishedAt ? `发布 ${item.articleMetadata.publishedAt}` : null,
      item.articlePaper?.doi ? `DOI ${item.articlePaper.doi}` : null,
      item.articlePaper?.pmid ? `PMID ${item.articlePaper.pmid}` : null,
      item.articlePaper?.arxiv ? `arXiv ${item.articlePaper.arxiv}` : null,
      item.articleRecovery && item.articleRecovery.status !== "unneeded" ? `论文检索 ${item.articleRecovery.status}` : null,
      item.articleUnderstanding ? `内容理解 ${item.articleUnderstanding.status}` : null,
      item.understandingTaskId ? `理解任务 ${item.understandingTaskId}` : null,
    ].filter(Boolean);
    if (article.length) console.log(`  ${article.join(" · ")}`);
  }
  const bits = [
    ...item.tags.map((t) => `#${t}`),
    item.origin,
    item.rootId ? `from #${item.rootId}` : null,
    `updated ${new Date(item.updatedAt).toLocaleDateString()}`,
  ].filter(Boolean);
  console.log(`  ${bits.join(" · ")}`);
  if (item.note) console.log(`  ${item.note.slice(0, 300)}`);
  if (item.checkError) console.log(`  ${item.checkError}`);
}

function printArticleDetail(detail: ArticleDetail): void {
  console.log(`${detail.id}  ${detail.title ?? detail.url}`);
  console.log(detail.url);
  if (detail.metadata) {
    const metadata = [
      detail.metadata.accountName ? `公众号 ${detail.metadata.accountName}${detail.metadata.accountAlias ? ` (${detail.metadata.accountAlias})` : ""}` : null,
      detail.metadata.author ? `作者 ${detail.metadata.author}` : null,
      detail.metadata.publishedAt ? `发布 ${detail.metadata.publishedAt}` : null,
      `类型 ${detail.metadata.articleType}`,
      detail.metadata.source === "forwarded_card" ? "仅转发卡片" : "页面提取",
    ].filter(Boolean);
    console.log(metadata.join(" · "));
    if (detail.metadata.description) console.log(`摘要：${detail.metadata.description}`);
  }
  const paper = [detail.paper.title, detail.paper.authors.join("; "), detail.paper.venue, detail.paper.year ? String(detail.paper.year) : null].filter(Boolean);
  if (paper.length) console.log(`论文：${paper.join(" · ")}`);
  const ids = [detail.paper.doi ? `DOI ${detail.paper.doi}` : null, detail.paper.pmid ? `PMID ${detail.paper.pmid}` : null, detail.paper.arxiv ? `arXiv ${detail.paper.arxiv}` : null].filter(Boolean);
  if (ids.length) console.log(ids.join(" · "));
  if (detail.recovery && detail.recovery.status !== "unneeded") {
    console.log(`\n论文检索：${detail.recovery.status}${detail.recovery.reason ? ` · ${detail.recovery.reason}` : ""}`);
    if (detail.recovery.queries.length) console.log(`查询：${detail.recovery.queries.join(" · ")}`);
    for (const candidate of detail.recovery.candidates) console.log(`候选：${candidate.title} — ${candidate.url}`);
  }
  if (detail.understanding) {
    console.log(`\n${printUnderstanding(detail.understanding).join("\n")}`);
  } else console.log("\n内容理解尚未生成。");
  if (detail.understandingTask) console.log(`\n理解任务：${detail.understandingTask.id} (${detail.understandingTask.status})`);
  if (detail.evidence.length) {
    console.log(`\n证据片段：${detail.evidence.length}`);
    for (const evidence of detail.evidence) console.log(`[${evidence.id}] ${evidence.section}: ${evidence.text.slice(0, 240).replace(/\s+/g, " ")}${evidence.text.length > 240 ? "…" : ""}`);
  }
  if (detail.content) console.log(`\n正文：\n${detail.content}`);
}

function printUnderstanding(understanding: ArticleUnderstanding): string[] {
  const lines = [`状态：${understanding.status}`];
  if (understanding.researchQuestion) lines.push(`研究问题：${understanding.researchQuestion}`);
  const claims = (title: string, values: ArticleUnderstanding["conclusions"]): void => {
    if (!values.length) return;
    lines.push("", title);
    lines.push(...values.map((claim) => `- ${claim.text} [${claim.evidenceIds.join(", ")}]`));
  };
  claims("结论", understanding.conclusions);
  claims("方法", understanding.methods);
  claims("发现", understanding.findings);
  claims("局限", understanding.limitations);
  if (understanding.data.length) {
    lines.push("", "数据");
    for (const data of understanding.data) {
      const description = [data.name, data.source, data.sample, data.variables.join(", "), data.availability].filter(Boolean).join(" · ");
      lines.push(`- ${description} [${data.evidenceIds.join(", ")}]`);
    }
  }
  if (understanding.gaps.length) lines.push("", "未说明的信息", ...understanding.gaps.map((gap) => `- ${gap}`));
  return lines;
}

function lookupDescription(parsed: PaperLookupParsed): string {
  switch (parsed.kind) {
    case "doi":
      return `DOI ${parsed.doi}`;
    case "url":
      return "public URL";
    case "title":
      return parsed.author ? `title search “${parsed.title}” by ${parsed.author}` : `title search “${parsed.title}”`;
    case "author":
      return `works by ${parsed.author}${parsed.year ? ` in ${parsed.year}` : ""}`;
    case "keywords": {
      const terms = [parsed.keywords, parsed.author ? `by ${parsed.author}` : null, parsed.venue, parsed.year ? String(parsed.year) : null]
        .filter((value): value is string => !!value)
        .join(" · ");
      return `keyword search ${terms}`;
    }
    case "topic":
      return `topic search “${parsed.topic ?? ""}”${parsed.year ? ` (${parsed.year})` : ""}`;
  }
}

function lookupProviderLabel(provider: PaperCandidate["provider"]): string {
  if (provider === "openalex") return "OpenAlex";
  if (provider === "crossref") return "Crossref";
  if (provider === "pubmed") return "PubMed";
  return "direct URL";
}

function printLookup(result: PaperLookupResult): void {
  console.log(`${lookupDescription(result.parsed)} · ${result.exact ? "exact identifier" : "confirm before saving"}`);
  if (!result.candidates.length) {
    console.log(result.note ?? "No matching paper.");
    return;
  }
  result.candidates.forEach((candidate, i) => {
    const citation = [
      candidate.authors.length ? `${candidate.authors.slice(0, 3).join(", ")}${candidate.authors.length > 3 ? " et al." : ""}` : null,
      candidate.year ? String(candidate.year) : null,
      candidate.venue,
    ].filter(Boolean);
    console.log(`\n${i + 1}. ${candidate.title}`);
    if (citation.length) console.log(`   ${citation.join(" · ")}`);
    if (candidate.doi) console.log(`   doi:${candidate.doi}`);
    const provider = lookupProviderLabel(candidate.provider);
    console.log(`   ${candidate.url}  [${provider}]${candidate.savedId ? ` · saved as ${candidate.savedId}` : ""}`);
  });
  if (result.note) console.log(`\n${result.note}`);
  console.log("\nA lookup is not evidence. Saving does not fetch the page.");
}

async function main(argv: string[]): Promise<void> {
  // Internal child entrypoints used by a compiled binary, which has no checkout scripts to run.
  if (argv[0] === "__extract-pdf") {
    const { runPdfChild } = await import("./attachments-pdf");
    await runPdfChild(argv.slice(1));
    return;
  }
  if (argv[0] === "__browser-cli") {
    const { runBrowserCli } = await import("./browser-cli");
    await runBrowserCli(argv.slice(1));
    return;
  }
  if (argv[0] === "__snapshot-worker") {
    const { runSnapshotChild } = await import("./engine/snapshot-child");
    runSnapshotChild();
    return;
  }
  if (argv[0] === "__pi-worker") {
    // The Pi SDK runs in its own process. In a compiled executable this is the same binary with a
    // hidden entrypoint; in source it is `bun src/harness/pi-worker.ts`.
    const { runPiWorker } = await import("./harness/pi-worker");
    runPiWorker();
    return;
  }
  if (argv[0] === "__pi-native-tool") {
    const { runEmbeddedNativeTool } = await import("./pi-native-tool");
    await runEmbeddedNativeTool(argv[1] ?? "", argv[2] ?? "");
    return;
  }
  if (argv[0] === "mail") {
    const { mailCommand } = await import("./mailbox-cli");
    await mailCommand(argv.slice(1));
    return;
  }
  if (argv[0] === "outlook") {
    const { outlookCommand } = await import("./outlook-cli");
    await outlookCommand(argv.slice(1));
    return;
  }
  if (argv[0] === "social") {
    const { socialCommand } = await import("./social/cli");
    await socialCommand(argv.slice(1));
    return;
  }
  if (argv[0] === "plugins") {
    const { pluginCommand } = await import("./plugin-cli");
    await pluginCommand(argv.slice(1));
    return;
  }
  if (argv[0] === "pro" || argv[0] === "professional") {
    const { professionalCommand } = await import("./professional/cli");
    await professionalCommand(argv.slice(1));
    return;
  }
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      route: { type: "string" },
      effort: { type: "string" },
      cwd: { type: "string" },
      attach: { type: "string", multiple: true },
      task: { type: "string" },
      text: { type: "string" },
      scope: { type: "string" },
      platform: { type: "string" },
      out: { type: "string" },
      format: { type: "string" },
      wait: { type: "boolean" },
      interrupt: { type: "boolean" },
      new: { type: "boolean" },
      daily: { type: "boolean" },
      weekly: { type: "boolean" },
      telegram: { type: "boolean" },
      at: { type: "string" },
      weekday: { type: "string" },
      day: { type: "string" },
      project: { type: "string" },
      authorize: { type: "string" },
      zh: { type: "boolean" },
      title: { type: "string" },
      note: { type: "string" },
      tag: { type: "string", multiple: true },
      authors: { type: "string" },
      year: { type: "string" },
      venue: { type: "string" },
      doi: { type: "string" },
      add: { type: "string" },
      id: { type: "string" },
      name: { type: "string" },
      lang: { type: "string" },
      discipline: { type: "string" },
      "no-run": { type: "boolean" },
      "save-only": { type: "boolean" },
      read: { type: "boolean" },
      yes: { type: "boolean" },
      force: { type: "boolean" },
      "force-platform": { type: "boolean" },
      "allow-unverified": { type: "boolean" },
      timeout: { type: "string" },
      json: { type: "boolean" },
      browser: { type: "boolean" },
      headful: { type: "boolean" },
      snapshot: { type: "boolean" },
      "no-snapshot": { type: "boolean" },
      run: { type: "string" },
      preview: { type: "boolean" },
      limit: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });
  const [cmd, ...rest] = positionals;
  if (!cmd || cmd === "help" || values.help) {
    console.log(HELP);
    return;
  }
  if ((values.id !== undefined || values.name !== undefined || values.lang !== undefined) && !(cmd === "harness" && rest[0] === "init")) {
    throw new Error("--id, --name and --lang are only valid with `vic harness init`");
  }
  const text = rest.join(" ");
  // Network commands (outlook, mail, update, paper) need the same egress the daemon uses.
  try {
    applyOutboundProxy();
  } catch (error) {
    console.warn(`Ignoring the outbound proxy: ${(error as Error).message}`);
  }
  switch (cmd) {
    case "url": {
      const { localDaemonOpenUrl } = await import("./daemon/control");
      console.log(localDaemonOpenUrl());
      return;
    }
    case "start":
    case "stop": {
      if (rest.length) throw new Error(`用法：vicbot ${cmd}`);
      if (process.env.VICBOT_URL && !daemonIsLocal(base())) throw new Error("请在运行 VicBot 的电脑上启停服务。");
      const { startLocalDaemon, stopLocalDaemon } = await import("./daemon/control");
      const message = cmd === "start" ? await startLocalDaemon((await import("./service")).launchCommand()) : await stopLocalDaemon();
      console.log(message);
      return;
    }
    case "serve":
      await (await import("./server")).serve();
      return;
    case "run": {
      if (!text) throw new Error("usage: vic run <text>");
      const snapshot = values.snapshot === true ? true : values["no-snapshot"] === true ? false : undefined;
      const attachments = await uploadAttachments(values.attach ?? []);
      // A remote daemon cannot see this machine's folders. Only send a cwd the person named;
      // otherwise let the daemon use its own configured work directory.
      const cwd = values.cwd ?? (daemonIsLocal(base()) ? process.cwd() : undefined);
      let r: { task?: Task };
      try {
        r = await event<{ task?: Task }>({ type: "say", text, fresh: true, route: values.route, effort: values.effort, cwd, snapshot, attachments: attachments.length ? attachments : undefined, browser: values.browser === true || values.headful === true, browserMode: values.headful ? "headful" : undefined });
      } catch (err) {
        throw attachments.length ? attachSendError(err, attachments) : err;
      }
      if (!r.task) return console.log("(answered by the host; see the thread)");
      console.log(line(r.task));
      if (values.wait) {
        const t = await wait(r.task.id);
        console.log(`\n${t.status}${t.statusReason ? `: ${t.statusReason}` : ""}\n\n${t.result ?? ""}`);
      }
      return;
    }
    case "say": {
      if (!text) throw new Error("usage: vic say <text>");
      if (values.browser || values.headful) {
        if (values.task) await call(`/v1/tasks/${values.task}/browser`, { enabled: true, ...(values.headful ? { mode: "headful" } : {}) });
      }
      const snapshot = values.snapshot === true ? true : values["no-snapshot"] === true ? false : undefined;
      const attachments = await uploadAttachments(values.attach ?? []);
      type SayResult = { task?: Task; note?: { id: string; taskId: string }; row?: { id: number; frame?: { decision: string; taskId: string; reason: string; alt: string | null } | null } };
      let r: SayResult;
      try {
        r = await event<SayResult>({ type: "say", text, taskId: values.task, fresh: values.new, interrupt: values.interrupt, snapshot, attachments: attachments.length ? attachments : undefined, browser: values.browser === true || values.headful === true, browserMode: values.headful ? "headful" : undefined });
      } catch (err) {
        throw attachments.length ? attachSendError(err, attachments) : err;
      }
      if ((values.browser || values.headful) && !values.task) {
        const target = r.note?.taskId ?? r.task?.id;
        if (target) await call(`/v1/tasks/${target}/browser`, { enabled: true, ...(values.headful ? { mode: "headful" } : {}) });
      }
      const f = r.row?.frame;
      if (f && !values.task) console.log(`framed: ${f.decision} #${f.taskId} (${f.reason})${f.alt ? ` · close call: #${f.alt}` : ""} · move it with: vic reframe ${r.row!.id} new|<task>`);
      if (r.note) console.log(`queued note ${r.note.id} for #${r.note.taskId}`);
      else if (r.task) console.log(line(r.task));
      else if (f?.decision === "ack") console.log(`noted in #${f.taskId}`);
      else {
        const rows = await call<{ author: string; text: string }[]>("/v1/thread");
        console.log(rows.filter((x) => x.author === "host").at(-1)?.text ?? "");
      }
      return;
    }
    case "reframe": {
      if (!rest[0] || !rest[1]) throw new Error("usage: vic reframe <message id> new|<task>");
      const r = await event<{ task?: Task; note?: { taskId: string } }>({ type: "reframe", rowId: Number(rest[0]), to: rest[1] });
      console.log(r.task ? `split into ${line(r.task)}` : `moved to #${r.note?.taskId}`);
      return;
    }
    case "ls":
      for (const t of await call<Task[]>("/v1/tasks")) console.log(line(t));
      return;
    case "show": {
      const d = await call<{ task: Task; runs: { id: string; harness: string; purpose: string; outcome: string | null; templateHash: string; usage: { input: number; cacheRead: number }; snapshot?: SnapshotRef | null; snapshotError?: string | null }[]; checks: { checkId: string; ok: boolean; detail: string }[]; notes: { id: string; status: string; text: string }[]; ledger?: { action: string; ts: number; detail: Record<string, unknown> }[] }>(`/v1/tasks/${rest[0]}`);
      console.log(line(d.task));
      console.log(`cwd ${d.task.cwd} · trust ${d.task.trust} · shape ${d.task.shape} · used ${d.task.used.toolCalls}/${d.task.budget.toolCalls} calls`);
      if (d.task.statusReason) console.log(`reason: ${d.task.statusReason}`);
      for (const r of d.runs) {
        const snap = r.snapshot
          ? ` · snapshot ${r.snapshot.changes ? `+${r.snapshot.changes.added} ~${r.snapshot.changes.modified} -${r.snapshot.changes.deleted}` : "taken; changes not recorded"}`
          : r.snapshotError
            ? " · snapshot failed"
            : "";
        console.log(`  run ${r.id} ${r.harness} ${r.purpose} → ${r.outcome ?? "running"} · template ${r.templateHash} · ${r.usage.input ? Math.round((r.usage.cacheRead / r.usage.input) * 100) : 0}% cached${snap}`);
      }
      for (const c of d.checks) console.log(`  check ${c.checkId} ${c.ok ? "ok" : "FAILED"}: ${c.detail.split("\n")[0]}`);
      for (const entry of (d.ledger ?? []).filter((row) => row.action.startsWith("semantic.")).slice(-8)) {
        const detail = entry.detail;
        console.log(`  decision ${entry.action}: ${String(detail.action ?? detail.reason ?? "")} · relation ${String(detail.relation ?? "?")} · route ${String(detail.route ?? "?")}/${String(detail.effort ?? "?")} · capabilities ${Array.isArray(detail.capabilityIds) ? detail.capabilityIds.join(",") || "none" : "none"} · evidence ${Array.isArray(detail.answerEvidence) ? detail.answerEvidence.length : 0} · model ${String(detail.model ?? "unknown")} · ${String(detail.elapsedMs ?? "?")} ms`);
      }
      for (const n of d.notes) console.log(`  note ${n.id} ${n.status}: ${n.text.slice(0, 80)}`);
      if (d.task.result) console.log(`\n${d.task.result}`);
      return;
    }
    case "handoff": {
      if (!rest[0]) throw new Error("usage: vic handoff <task id> [--json]");
      const sheet = await call<HandoffSheet>(`/v1/tasks/${rest[0]}/handoff`);
      console.log(values.json ? JSON.stringify(sheet, null, 2) : sheet.markdown);
      return;
    }
    case "snapshots": {
      const id = rest[0];
      if (!id) throw new Error("usage: vic snapshots <task id> [--run id] [--json]");
      if (values.run) {
        const detail = await call<{
          snapshot: SnapshotRef;
          id: string;
          cwd: string;
          createdAt: number;
          complete: boolean;
          bytes: number;
          files: { path: string; kind: "file" | "symlink"; size: number; mode: number; target?: string }[];
          filesTruncated: boolean;
          dirs: string[];
          dirsTruncated: boolean;
          skipped: { path: string; reason: string }[];
          excluded: string[];
          pathsTruncated: boolean;
        }>(`/v1/tasks/${id}/snapshots/${values.run}`);
        if (values.json) return console.log(JSON.stringify(detail, null, 2));
        const snap = detail.snapshot;
        console.log(`snapshot ${snap.runId} · ${new Date(snap.createdAt).toLocaleString()} · ${snap.files} file(s), ${snap.dirs} dir(s), ${bytes(snap.bytes)}`);
        console.log(`cwd ${detail.cwd}`);
        printChanges(snap.changes);
        const changes = new Map((snap.changes?.paths ?? []).map((p) => [p.path, p]));
        if (detail.files.length) {
          console.log(`\nCaptured files${detail.filesTruncated ? ` (first ${detail.files.length} of ${snap.files})` : ""}`);
          for (const f of detail.files) {
            const change = changes.get(f.path);
            const mark = change ? (change.kind === "added" ? "+" : change.kind === "deleted" ? "-" : "~") : " ";
            const detailText = change?.detail ? ` · ${change.detail}` : "";
            const kind = f.kind === "symlink" ? ` -> ${f.target ?? ""}` : "";
            console.log(`  ${mark} ${f.path}${kind}${detailText}`);
          }
        }
        if (detail.dirs.length) console.log(`\n${detail.dirs.length} director${detail.dirs.length === 1 ? "y" : "ies"} captured${detail.dirsTruncated ? " (list truncated)" : ""}`);
        if (detail.excluded.length) console.log(`Excluded by name: ${detail.excluded.slice(0, 20).join(", ")}${detail.excluded.length > 20 || detail.pathsTruncated ? " …" : ""}`);
        if (detail.skipped.length) console.log(`Not compared: ${detail.skipped.map((s) => `${s.path} (${s.reason})`).slice(0, 10).join(", ")}`);
        console.log("\nContents and hashes stay on the daemon. See how the folder now differs from this capture with:");
        console.log(`  vic restore ${id} --run ${values.run} --preview`);
        return;
      }
      const d = await call<{ task: Task; runs: { id: string; purpose: string; status: string; outcome: string | null; snapshot?: SnapshotRef | null; snapshotError?: string | null }[] }>(`/v1/tasks/${id}`);
      if (values.json) return console.log(JSON.stringify({ task: d.task.id, enabled: d.task.snapshot === true, runs: d.runs.filter((r) => r.snapshot || r.snapshotError) }, null, 2));
      console.log(`#${d.task.id} workspace captures: ${d.task.snapshot === true ? "on" : "off"} · ${d.task.cwd}`);
      const runs = d.runs.filter((r) => r.snapshot || r.snapshotError);
      if (!runs.length) {
        console.log(d.task.snapshot === true ? "No capture yet. The next worker run will take one." : "No captures. Turn them on with: vic snapshot <id> on");
        return;
      }
      for (const r of runs) {
        if (r.snapshotError) {
          console.log(`  ${r.id} ${r.purpose}: capture failed — ${r.snapshotError}`);
          continue;
        }
        const s = r.snapshot!;
        console.log(`  ${r.id} ${r.purpose} · ${new Date(s.createdAt).toLocaleString()} · ${s.files} file(s), ${s.dirs} dir(s), ${bytes(s.bytes)} · ${s.excluded} excluded · ${r.outcome ?? r.status}`);
        printChanges(s.changes);
      }
      return;
    }
    case "restore": {
      const id = rest[0];
      if (!id) throw new Error("usage: vic restore <task id> --run <run id> --preview [--json]");
      if (rest[1]) throw new Error(`unexpected argument "${rest[1]}"`);
      if (!values.run) throw new Error("name the run to preview: vic snapshots <task id> lists captures");
      if (!values.preview) throw new Error("applying a restore is not implemented yet; pass --preview for the read-only plan");
      const plan = await call<RestorePreview>(`/v1/tasks/${id}/snapshots/${values.run}/restore`);
      if (values.json) {
        console.log(JSON.stringify(plan, null, 2));
        if (!plan.complete) process.exitCode = 1;
        return;
      }
      console.log(`Restore preview · #${plan.taskId} · capture ${plan.runId} · taken ${new Date(plan.capture.createdAt).toLocaleString()}`);
      console.log(`cwd ${plan.capture.cwd}`);
      const a = plan.actions;
      console.log(`Plan: ${a.write} write(s) · ${a.delete} delete(s) · ${a.mkdir} new director${a.mkdir === 1 ? "y" : "ies"} · ${a.rmdir} removed director${a.rmdir === 1 ? "y" : "ies"} · ${a.keep} kept · ${a.unchanged} unchanged`);
      if (plan.blobs.checked) console.log(`Content blobs: ${plan.blobs.checked} checked · ${plan.blobs.ok} ok · ${bytes(plan.blobs.bytes)} verified`);
      for (const path of plan.paths) {
        const mark = path.action === "write" ? "~" : path.action === "delete" ? "-" : path.action === "mkdir" ? "+" : path.action === "rmdir" ? "-" : "=";
        console.log(`  ${mark} ${path.path}${path.kind === "dir" ? "/" : ""} · ${path.action}`);
      }
      if (plan.truncated) console.log(`  … only the first ${plan.paths.length} paths are listed; the counts cover the whole plan.`);
      if (plan.blockers.length) {
        console.log("\nBlocked:");
        for (const blocker of plan.blockers) console.log(`  ! [${blocker.kind}] ${blocker.message}`);
        console.log("\nNothing was changed. Applying a restore is not implemented yet.");
        process.exitCode = 1;
        return;
      }
      console.log("\nNo blockers. Nothing was changed. Applying a restore is not implemented yet.");
      return;
    }
    case "snapshot": {
      const id = rest[0];
      if (!id) throw new Error("usage: vic snapshot <task id> on|off");
      const action = rest[1];
      if (action !== "on" && action !== "off") {
        const d = await call<{ task: Task }>(`/v1/tasks/${id}`);
        console.log(`#${d.task.id} workspace snapshots: ${d.task.snapshot === true ? "on" : "off"} · ${d.task.cwd}`);
        console.log("change it with: vic snapshot <id> on|off");
        return;
      }
      const t = await event<Task>({ type: "snapshot", taskId: id, enabled: action === "on" });
      console.log(`#${t.id} workspace snapshots ${t.snapshot === true ? "on" : "off"} from the next worker run.`);
      return;
    }
    case "status": {
      const local = process.env.VICBOT_URL ? null : await import("./daemon/control");
      const showState = (state: "stopped" | "unavailable") => console.log(values.json ? JSON.stringify({ state }) :
        state === "stopped" ? "VicBot 已停止。运行 vicbot start 启动。" : "VicBot 正在启动、停止或暂时无法访问。");
      if (local && !local.daemonHasLock()) {
        showState("stopped");
        return;
      }
      const view = await call<SystemView>("/v1/system", undefined, "GET", local?.localDaemonUrl()).catch((error: Error) => {
        if (!local || !error.message.startsWith("cannot reach VicBot")) throw error;
        showState(local.daemonHasLock() ? "unavailable" : "stopped");
        return null;
      });
      if (!view) return;
      if (values.json) {
        console.log(JSON.stringify(view, null, 2));
        return;
      }
      const money = (n: number) => (n === 0 ? "$0" : n >= 1 ? `$${n.toFixed(2)}` : `$${n.toFixed(4)}`);
      const size = (n: number | null) => (n === null ? "unknown" : n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} kB` : `${(n / (1024 * 1024)).toFixed(1)} MB`);
      const up = view.uptimeSec < 60 ? `${view.uptimeSec}s` : view.uptimeSec < 3600 ? `${Math.floor(view.uptimeSec / 60)}m` : `${Math.floor(view.uptimeSec / 3600)}h ${Math.floor((view.uptimeSec % 3600) / 60)}m`;
      console.log(`VicBot ${view.version} · ${view.mode} · ${view.platform}/${view.arch} · pid ${view.pid} · up ${up}`);
      console.log(`  Bun ${view.bun} · RSS ${size(view.memory.rss)} · JS heap used ${size(view.memory.heapUsed)}`);
      const c = view.counts;
      console.log(`Store`);
      console.log(`  database ${size(view.storage.databaseBytes)} · WAL ${size(view.storage.walBytes)} · log ${size(view.storage.logBytes)} (${view.storage.logFiles} file(s))`);
      console.log(`  ${c.tasks} task(s) (${c.openTasks} open) · ${c.conversations} conversation(s) · ${c.runs} run(s) (${c.runningRuns} running)`);
      console.log(`  ${c.messages} message(s) · ${c.openCards} open card(s) · ${c.watchesArmed} armed watch(es) (${c.watchesDue} due) · ${c.watchDeliveriesPending} pending deliver(ies)`);
      console.log(`  ${c.attachments} attachment(s) (${size(c.attachmentBytes)}) · ${c.library} saved source(s)`);
      console.log(`Harness`);
      for (const h of view.harness) {
        const state = h.available ? h.state : `${h.state}, unavailable`;
        const retry = h.retryAt ? ` · retry ${new Date(h.retryAt).toLocaleTimeString()}` : "";
        console.log(`  ${h.id} — ${state}${retry}${h.problem ? ` · ${h.problem}` : ""}`);
      }
      if (!view.harness.length) console.log(`  none available`);
      console.log(`Spend today`);
      for (const line of dailyCapLines(view.dailyCap, money)) console.log(line);
      return;
    }
    case "usage": {
      const view = await call<UsageView>("/v1/usage");
      if (values.json) {
        console.log(JSON.stringify(view, null, 2));
        return;
      }
      const money = (n: number) => (n === 0 ? "$0" : n >= 1 ? `$${n.toFixed(2)}` : `$${n.toFixed(4)}`);
      const tokens = (u: { input: number; output: number; cacheRead: number }) => `${u.input.toLocaleString()} in · ${u.output.toLocaleString()} out · ${u.cacheRead.toLocaleString()} cached`;
      console.log(`Today since ${new Date(view.daySince).toLocaleString()} (${view.timeZone})`);
      console.log(`  ${money(view.today.cost)} · ${tokens(view.today)} · ${view.today.runs} completed run(s)`);
      // An older daemon does not send the daily guard; say so rather than failing the whole view.
      for (const line of dailyCapLines(view.cap, money)) console.log(line);
      console.log(`All recorded`);
      console.log(`  ${money(view.allTime.cost)} · ${tokens(view.allTime)} · ${view.allTime.runs} completed run(s)`);
      console.log(`  ${view.allTime.reportedRuns} reported · ${view.allTime.unreportedRuns} unreported · ${view.allTime.unknownRuns} legacy unknown · ${view.allTime.costUnknownRuns} cost unknown · ${view.allTime.partialRuns} partly rejected`);
      if (view.running) console.log(`  ${view.running} run(s) in flight are not included until they end`);
      if (view.byRoot.length) {
        console.log(`\nBy conversation${view.rootsTruncated ? ` (top ${view.byRoot.length} of ${view.roots})` : ""}`);
        for (const r of view.byRoot) {
          const flags = [r.unreportedRuns ? `${r.unreportedRuns} unreported` : null, r.unknownRuns ? `${r.unknownRuns} legacy unknown` : null, r.costUnknownRuns ? `${r.costUnknownRuns} cost unknown` : null, r.partialRuns ? `${r.partialRuns} partly rejected` : null].filter(Boolean).join(" · ");
          console.log(`  #${r.rootId} ${r.title.slice(0, 60)} — ${money(r.cost)} · ${r.runs} run(s)${flags ? ` · ${flags}` : ""}`);
        }
      }
      if (view.recent.length) {
        console.log(`\nRecent runs`);
        for (const r of view.recent) {
          const cost = r.reported === "none" ? "usage not reported" : r.costReported === "none" ? "cost not reported" : r.costReported === "unknown" ? "legacy cost, status unknown" : money(r.usage.cost);
          console.log(`  ${new Date(r.endedAt).toLocaleString()} #${r.taskId} ${r.purpose} ${r.harness} — ${cost}${r.partial ? " · partly rejected" : ""}`);
        }
      }
      if (view.truncated) console.log(`\nOnly the newest ${view.runLimit.toLocaleString()} run rows were scanned; older spend is not included.`);
      return;
    }
    case "sources": {
      if (!rest[0]) throw new Error("usage: vic sources <task id>");
      const view = await call<SourcesView>(`/v1/tasks/${rest[0]}/sources`);
      if (!view.sources.length) return console.log(`No source URLs were recorded in conversation #${view.rootId}. The tool log is summarized, so absence is not proof that nothing was read.`);
      for (const s of view.sources) {
        const flags = [
          s.reported ? `reported fetched${s.reportedBy.length ? ` by ${s.reportedBy.join(", ")}` : ""} (unverified)` : null,
          s.cited ? "cited" : "seen",
          s.consulted ? `tool input via ${s.tools.join(", ") || "a tool"}` : null,
          s.partial ? "truncated in the record" : null,
        ].filter(Boolean).join(" · ");
        console.log(`${s.cited ? "●" : s.reported ? "◐" : "○"} ${s.title ? `${s.title} — ` : ""}${s.host}`);
        console.log(`  ${s.url}`);
        console.log(`  ${flags}`);
        for (const r of s.reports) {
          const meta = [
            r.accessedAt ? `access ${new Date(r.accessedAt).toISOString()}` : "no access time",
            r.tool ? `via ${r.tool}` : null,
            r.harness ? `run by ${r.harness}` : null,
          ]
            .filter(Boolean)
            .join(" · ");
          console.log(`  report: ${meta}`);
          if (r.span) console.log(`  span: ${r.span.slice(0, 300)}`);
        }
      }
      if (view.truncated) console.log(`\n(the source list is capped at 500)`);
      if (view.tasksTruncated) console.log(`\n(the conversation has more than 60 tasks; some were not scanned)`);
      return;
    }
    case "library": {
      const sub = rest[0] ?? "ls";
      const tags = values.tag ?? [];
      if (sub === "ls") {
        const params = new URLSearchParams();
        const q = rest.slice(1).join(" ");
        if (q) params.set("q", q);
        if (tags[0]) params.set("tag", tags[0]);
        const view = await call<LibraryView>(`/v1/library?${params.toString()}`);
        if (!view.items.length) {
          console.log(view.total ? `No saved sources match. ${view.total} saved.` : "No saved sources yet. Add one with: vic library add <url>");
          return;
        }
        for (const item of view.items) printSavedSource(item);
        if (view.matched !== view.total) console.log(`\n${view.matched} of ${view.total} saved sources.`);
        return;
      }
      if (sub === "import-zotero" || sub === "import-endnote") {
        const file = rest[1];
        if (!file) throw new Error(`usage: vic library ${sub} <path>`);
        const { importZotero, importEndNote, libraryImportInstalled } = await import("./library-import");
        if (!libraryImportInstalled()) {
          throw new Error("the Library import plugin is not installed. Choose Settings → Connections and extensions → Import references, then retry.");
        }
        const result = sub === "import-zotero" ? importZotero(file) : importEndNote(file);
        console.log(`Imported ${result.imported} new, merged ${result.merged}, skipped ${result.skipped}.`);
        for (const error of result.errors) console.log(`  skipped: ${error}`);
        return;
      }
      if (sub === "find") {
        const query = rest.slice(1).join(" ").trim();
        if (!query) throw new Error("usage: vic library find <DOI|title|author|topic|keywords|URL> [--add N]");
        const result = await call<PaperLookupResult>("/v1/library/lookup", { query });
        printLookup(result);
        if (values.add) {
          const pick = Number(values.add);
          if (!Number.isInteger(pick) || pick < 1 || pick > result.candidates.length) throw new Error("--add must pick a candidate number shown above");
          const candidate = result.candidates[pick - 1]!;
          const provider = candidate.provider === "url" ? null : lookupProviderLabel(candidate.provider);
          const r = await call<{ item: SavedSource; created: boolean; mergedBy?: string }>("/v1/library", {
            url: candidate.url,
            ...(candidate.provider === "url" ? {} : { title: candidate.title, metadataSource: candidate.provider }),
            authors: candidate.authors,
            year: candidate.year,
            venue: candidate.venue,
            doi: candidate.doi,
            origin: "manual",
            originDetail: provider ? `Found via ${provider} lookup` : "Saved from a pasted URL",
          });
          console.log(`\n${r.created ? "saved" : r.mergedBy === "doi" ? "already saved by DOI; merged" : "already saved; merged"} ${r.item.id}  ${r.item.title ?? r.item.url}`);
        }
        return;
      }
      if (sub === "add") {
        const url = rest[1];
        if (!url) throw new Error("usage: vic library add <url> [--title t] [--note n] [--tag tag] [--task id] [--authors \"A; B\"] [--year y] [--venue v] [--doi d]");
        const r = await call<{ item: SavedSource; created: boolean }>("/v1/library", {
          url,
          title: values.title,
          note: values.note,
          tags,
          taskId: values.task,
          origin: "manual",
          ...(values.authors ? { authors: values.authors.split(";").map((a) => a.trim()).filter(Boolean) } : {}),
          year: values.year,
          venue: values.venue,
          doi: values.doi,
        });
        console.log(`${r.created ? "saved" : "already saved; existing note kept"} ${r.item.id}  ${r.item.title ?? r.item.url}`);
        console.log(r.item.url);
        return;
      }
      if (sub === "rm" || sub === "remove") {
        if (!rest[1]) throw new Error("usage: vic library rm <id>");
        const r = await call<{ removed: boolean }>(`/v1/library/${encodeURIComponent(rest[1])}/delete`, {});
        console.log(r.removed ? "removed" : "not saved");
        return;
      }
      if (sub === "check") {
        if (!rest[1]) throw new Error("usage: vic library check <id>");
        const item = await call<SavedSource>(`/v1/library/${encodeURIComponent(rest[1])}/check`, {});
        console.log(`${item.id}  ${item.status}${item.httpStatus !== null ? ` (HTTP ${item.httpStatus})` : ""}${item.contentType ? ` · ${item.contentType}` : ""}${item.checkError ? ` · ${item.checkError}` : ""}`);
        console.log("Reachability only; this does not say the page supports a claim.");
        return;
      }
      if (sub === "article") {
        if (!rest[1]) throw new Error("usage: vic library article <id>");
        printArticleDetail(await call<ArticleDetail>(`/v1/library/${encodeURIComponent(rest[1])}/article`));
        return;
      }
      if (sub === "understand") {
        if (!rest[1]) throw new Error("usage: vic library understand <id> [--effort e]");
        const result = await call<{ item: SavedSource; task: Task }>(`/v1/library/${encodeURIComponent(rest[1])}/article/understand`, { effort: values.effort, force: values.force === true });
        console.log(`article understanding ${result.task.id} (${result.task.status}) for ${result.item.id}`);
        console.log(`follow it with: vic show ${result.task.id}`);
        return;
      }
      if (sub === "export") {
        const format = values.format ?? "bibtex";
        if (!["bibtex", "bib", "ris"].includes(format)) throw new Error("format must be bibtex or ris");
        const body = await raw(`/v1/library/export?format=${encodeURIComponent(format)}`);
        if (values.out) {
          const target = resolve(values.out);
          mkdirSync(dirname(target), { recursive: true });
          writeFileSync(target, body);
          console.log(`wrote ${target}`);
        } else console.log(body);
        return;
      }
      throw new Error("usage: vic library ls|find|add|rm|check|article|understand|export ...");
    }
    case "paper": {
      if (!text.trim()) throw new Error("usage: vic paper \"<forwarded post with an arXiv, DOI or publisher link>\" [--cwd dir] [--effort e] [--save-only] [--read]");
      const r = await call<{
        item: SavedSource;
        created: boolean;
        alreadySaved: boolean;
        lookupNote: string | null;
        matches: { item: SavedSource; why: string[]; excerpt: string }[];
        notes: { note: { key: string; subject: string; text: string }; why: string[]; excerpt: string; ord: number; chunks: number }[];
        task: Task | null;
        article?: { url: string; title: string | null; excerpt: string; paperUrl: string | null; fetched: boolean; note: string | null } | null;
        understandingTask?: Task | null;
        recoveryStatus?: ArticleRecovery["status"];
        paperFound?: boolean;
      }>("/v1/papers", { text, cwd: values.cwd, effort: values.effort, brief: values["save-only"] !== true, read: values.read === true });
      console.log(`${r.created ? "saved" : "already saved; existing note kept"} ${r.item.id}  ${r.item.title ?? r.item.url}`);
      console.log(r.item.url);
      if (r.article) {
        console.log(`wechat article: ${r.article.url}`);
        if (!r.article.fetched) console.log(`article read: ${r.article.note ?? "could not read the article"}`);
        if (!r.paperFound) console.log("no paper link was selected; article metadata and available evidence were saved");
        const article = [
          r.item.articleMetadata?.accountName ? `公众号 ${r.item.articleMetadata.accountName}` : null,
          r.item.articleMetadata?.author ? `作者 ${r.item.articleMetadata.author}` : null,
          r.item.articleMetadata?.publishedAt ? `发布 ${r.item.articleMetadata.publishedAt}` : null,
          r.item.articlePaper?.doi ? `DOI ${r.item.articlePaper.doi}` : null,
          r.item.articlePaper?.pmid ? `PMID ${r.item.articlePaper.pmid}` : null,
          r.item.articlePaper?.arxiv ? `arXiv ${r.item.articlePaper.arxiv}` : null,
          r.recoveryStatus ? `论文检索 ${r.recoveryStatus}` : null,
        ].filter(Boolean);
        if (article.length) console.log(article.join(" · "));
      }
      if (r.lookupNote) console.log(`note: ${r.lookupNote}`);
      if (r.matches.length) {
        console.log(`\n${r.matches.length} related record${r.matches.length === 1 ? "" : "s"} recalled:`);
        for (const m of r.matches) {
          console.log(`  ${m.item.id}  ${m.item.title ?? m.item.url}`);
          console.log(`    why: ${m.why.join("; ")}`);
          if (m.excerpt) console.log(`    note: ${m.excerpt}`);
        }
      } else {
        console.log("\nNo saved record overlaps this paper (the library only holds what you saved).");
      }
      if (r.notes.length) {
        console.log(`\n${r.notes.length} memory note${r.notes.length === 1 ? "" : "s"} recalled:`);
        for (const n of r.notes) {
          const position = n.chunks > 0 ? ` · chunk ${n.ord + 1}/${n.chunks}` : "";
          console.log(`  ${n.note.key} [${n.note.subject}]${position}`);
          console.log(`    why: ${n.why.join("; ")}`);
          console.log(`    ${n.excerpt}`);
        }
      }
      if (r.task) console.log(`\nbriefing ${r.task.id} (${r.task.status}). Follow it with: vic show ${r.task.id}`);
      else console.log("\nsaved only; no paper briefing task.");
      if (r.understandingTask) console.log(`article understanding ${r.understandingTask.id} (${r.understandingTask.status}). Follow it with: vic show ${r.understandingTask.id}`);
      return;
    }
    case "market": {
      const sub = rest[0] ?? "ls";
      if (sub === "dirs") {
        const { packDirs } = await import("./market");
        for (const d of packDirs()) console.log(`${d.origin.padEnd(8)} ${d.dir}`);
        return;
      }
      if (sub === "check") {
        const target = rest[1];
        if (!target) throw new Error("usage: vic market check <dir|pack.json>");
        const { digestPack, MAX_PACK_BYTES, parsePack } = await import("./market");
        const path = resolve(target);
        if (!existsSync(path)) throw new Error(`no such path: ${path}`);
        if (lstatSync(path).isSymbolicLink()) throw new Error(`${path}: symlinks are not followed; use the real path`);
        const file = lstatSync(path).isDirectory() ? join(path, "pack.json") : path;
        if (!existsSync(file)) throw new Error(`no pack.json in ${path}`);
        const stat = lstatSync(file);
        if (!stat.isFile()) throw new Error(`${file}: pack must be a regular file, not a symlink or special file`);
        if (stat.size > MAX_PACK_BYTES) throw new Error(`${file}: pack is larger than ${MAX_PACK_BYTES} bytes`);
        let data: unknown;
        try {
          data = JSON.parse(readFileSync(file, "utf8"));
        } catch {
          throw new Error(`${file}: pack is not valid JSON`);
        }
        let pack: MarketPack;
        try {
          pack = parsePack(data);
        } catch (err) {
          throw new Error(`${file}: ${(err as Error).message}`);
        }
        console.log(`valid  ${pack.id} v${pack.version}  sha256:${digestPack(pack)}`);
        console.log(`${pack.name} · ${pack.discipline} · ${pack.skills.length} skills · ${pack.sources.length} sources · ${pack.tools.length} tools`);
        console.log("Declarative only: installing this pack runs no code.");
        return;
      }
      if (sub === "show") {
        const id = rest[1];
        if (!id) throw new Error("usage: vic market show <id>");
        const view = await call<MarketView>("/v1/market");
        const e = view.packs.find((x) => x.pack.id === id);
        if (!e) throw new Error(`no pack "${id}"`);
        printMarketPack(e.pack);
        console.log(`\nSource: ${e.source}  sha256:${e.digest}  ${e.origin}`);
        console.log(e.installed ? `Installed ${e.installed.enabled ? "and enabled" : "but disabled"}${e.updateAvailable ? `; catalog has v${e.pack.version}, run: vic market install ${id}` : ""}.` : `Not installed. Install with: vic market install ${id}`);
        return;
      }
      if (sub === "install" || sub === "update") {
        const id = rest[1];
        if (!id) throw new Error(`usage: vic market ${sub} <id>`);
        const r = await call<{ install: { pack: MarketPack; enabled: boolean }; market: MarketView }>(`/v1/market/${encodeURIComponent(id)}/install`, {});
        console.log(`installed ${r.install.pack.id} v${r.install.pack.version}${r.install.enabled ? "" : " (disabled)"}`);
        console.log(
          r.install.enabled
            ? "New conversations that match this pack will use its persona and skills. Existing conversations keep the packs pinned when they started."
            : `This pack is disabled, so no conversation will use it. Enable it with: vic market enable ${id}`,
        );
        const e = r.market.packs.find((x) => x.pack.id === id);
        if (e) printMarketEntry(e);
        return;
      }
      if (sub === "rm" || sub === "remove") {
        const id = rest[1];
        if (!id) throw new Error("usage: vic market rm <id>");
        await call(`/v1/market/${encodeURIComponent(id)}/remove`, {});
        console.log(`removed ${id}. Existing conversations that pinned it will no longer receive its guidance.`);
        return;
      }
      if (sub === "enable" || sub === "disable") {
        const id = rest[1];
        if (!id) throw new Error(`usage: vic market ${sub} <id>`);
        const r = await call<{ market: MarketView }>(`/v1/market/${encodeURIComponent(id)}/enable`, { enabled: sub === "enable" });
        const e = r.market.packs.find((x) => x.pack.id === id);
        console.log(`${id} is now ${sub === "enable" ? "enabled" : "disabled"}.${e?.installed ? "" : " (installed, but no longer in the catalog)"}`);
        return;
      }
      if (sub !== "ls" && sub !== "list") throw new Error("usage: vic market ls|show|install|rm|enable|disable|check|dirs");
      const params = new URLSearchParams();
      const q = rest.slice(1).join(" ");
      if (q) params.set("q", q);
      if (values.discipline) params.set("discipline", values.discipline);
      const view = await call<MarketView>(`/v1/market?${params.toString()}`);
      if (!view.packs.length) {
        console.log(view.problems.length ? "No packs match. Some local packs did not parse; see below." : "No packs match.");
      } else {
        for (const e of view.packs) {
          printMarketEntry(e);
          console.log("");
        }
      }
      console.log(`${view.installed} installed · ${view.enabled} enabled · ${view.packs.length} matching pack${view.packs.length === 1 ? "" : "s"}`);
      if (view.problems.length) {
        console.log("\nPack problems:");
        for (const p of view.problems) console.log(`  ${p.source}: ${p.problem}`);
      }
      return;
    }
    case "citations": {
      if (!rest[0]) throw new Error("usage: vic citations <task id>");
      const v = await call<CitationView>(`/v1/tasks/${rest[0]}/citations`);
      if (!v.answerPresent) return console.log(v.note);
      console.log(`Coverage: ${v.cited}/${v.total} claims carry a citation${v.total ? ` (${Math.round(v.coverage * 100)}%)` : ""}${v.exempt ? `; ${v.exempt} no-change statement(s) not counted` : ""}`);
      console.log(v.note);
      for (const c of v.claims) {
        console.log(`${c.noChange ? "–" : c.cited ? "●" : "○"} ${c.text}`);
        if (c.sources.length) console.log(`  ${c.sources.join(" ")}`);
        else console.log(`  ${c.noChange ? "no-change statement; not counted by this task's citation check" : c.reason}`);
      }
      if (v.truncated) console.log(`(only the first ${v.claims.length} claims were checked)`);
      return;
    }
    case "export": {
      if (!rest[0]) throw new Error("usage: vic export <task id> [--out file] [--format md|json|html|bibtex|ris]");
      const format = values.format ?? "md";
      if (!["md", "json", "html", "bibtex", "ris"].includes(format)) throw new Error("format must be md, json, html, bibtex or ris");
      const body = await raw(`/v1/tasks/${rest[0]}/evidence?format=${format}`);
      if (values.out) {
        const target = resolve(values.out);
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, body);
        console.log(`wrote ${target}`);
      } else if (format === "json") console.log(JSON.stringify(JSON.parse(body), null, 2));
      else console.log(body);
      return;
    }
    case "cancel":
      console.log(line(await event<Task>({ type: "cancel", taskId: rest[0] })));
      return;
    case "terminate":
      console.log(line(await event<Task>({ type: "terminate", taskId: rest[0] })));
      return;
    case "route":
      console.log(JSON.stringify(await event({ type: "preview", text }), null, 2));
      return;
    case "answer":
      await event<Card>({ type: "answer", cardId: rest[0], option: rest[1], text: values.text });
      console.log("answered");
      return;
    case "cards":
      for (const c of await call<Card[]>("/v1/cards?open=1")) console.log(`${c.id}  ${c.kind.padEnd(13)} ${c.title}  [${c.options.map((o) => o.id).join(" | ")}${c.allowText ? " | --text" : ""}]`);
      return;
    case "search": {
      const q = rest.join(" ").trim();
      if (!q) throw new Error("usage: vic search <query> [--limit n]");
      const params = new URLSearchParams({ q });
      if (values.limit) params.set("limit", values.limit);
      const view = await call<SearchView>(`/v1/search?${params.toString()}`);
      const text = (parts: SearchSnippetPart[]) => parts.map((p) => p.text).join("").replace(/\s+/g, " ").trim();
      if (view.conversations.length) {
        console.log("Conversations");
        for (const c of view.conversations) {
          console.log(`  #${c.id}  ${c.title}  [${c.status.replace(/_/g, " ")}]  ${new Date(c.updatedAt).toLocaleString()}`);
          const snip = text(c.snippet);
          if (snip) console.log(`    ${snip}`);
        }
      }
      if (view.messages.length) {
        if (view.conversations.length) console.log("");
        console.log("Messages");
        for (const m of view.messages) {
          const conv = m.conversationId ? `#${m.conversationId}${m.conversationTitle ? ` ${m.conversationTitle}` : ""}` : "Home";
          console.log(`  ${conv} · ${m.author === "person" ? "you" : "VicBot"} · ${new Date(m.ts).toLocaleString()} · message ${m.rowId}`);
          const snip = text(m.snippet);
          if (snip) console.log(`    ${snip}`);
        }
      }
      if (!view.conversations.length && !view.messages.length) console.log("No matches.");
      else {
        const total = view.conversations.length + view.messages.length;
        console.log(`\n${view.conversations.length} conversation(s) · ${view.messages.length} message(s)${view.truncated ? ` · more match (showing up to ${view.limit} per group)` : ""}`);
      }
      if (view.note) console.log(view.note);
      return;
    }
    case "pair": {
      const r = await call<PairingOffer>("/v1/devices/code", { scope: values.scope ?? "standard" });
      if (values.json) {
        console.log(JSON.stringify(r, null, 2));
        return;
      }
      console.log(`Pairing code: ${r.code}\nValid until ${new Date(r.expiresAt).toLocaleTimeString()}, once.`);
      for (const address of r.addresses) console.log(`${address.reachable ? "→" : "·"} ${address.label}: ${address.url}${address.secure ? " (HTTPS)" : ""}${address.note ? ` · ${address.note}` : ""}`);
      if (r.pairUrl) console.log(`Pair link: ${r.pairUrl}`);
      if (r.warning) console.log(`Warning: ${r.warning}`);
      if (r.qrDataUrl && r.pairUrl && process.stdout.isTTY) {
        const QRCode = (await import("qrcode")).default;
        process.stdout.write(await QRCode.toString(r.pairUrl, { type: "terminal", small: true }));
      }
      return;
    }
    case "harness": {
      if (rest[0] === "init") {
        localOnly("init");
        const target = rest[1];
        if (!target) throw new Error("usage: vic harness init <dir> [--id id] [--name name] [--lang bun|python]");
        if (rest.length > 2) throw new Error(`unexpected argument "${rest[2]}"; usage: vic harness init <dir> [--id id] [--name name] [--lang bun|python]`);
        const lang = values.lang === "bun" || values.lang === "python" ? values.lang : undefined;
        if (values.lang !== undefined && lang === undefined) throw new Error("--lang must be bun or python");
        const { scaffoldHarness } = await import("./harness/scaffold");
        const r = scaffoldHarness(target, { id: values.id, name: values.name, lang });
        console.log(`Created ${r.id} at ${r.destination}`);
        for (const file of r.files) console.log(`  ${file}`);
        console.log("\nNext:");
        console.log(`  vic harness check ${r.destination}`);
        console.log(`  vic harness add ${r.destination} --yes && vic harness reload`);
        console.log("\nThe starter files no verdict, so a task using it fails closed until you implement real work.");
        return;
      }
      if (rest[0] === "add") {
        localOnly("add");
        const source = rest[1];
        if (!source) throw new Error("usage: vic harness add <dir|manifest.json> [--yes] [--force]");
        if (rest.length > 2) throw new Error(`unexpected argument "${rest[2]}"; usage: vic harness add <dir|manifest.json> [--yes] [--force]`);
        const { installHarness, planHarnessInstall } = await import("./harness/install");
        const plan = planHarnessInstall(source);
        if (plan.problems.length) {
          for (const problem of plan.problems) console.error(`✗ ${problem}`);
          process.exitCode = 1;
          return;
        }
        console.log(`${plan.id}${plan.name && plan.name !== plan.id ? ` — ${plan.name}` : ""}`);
        console.log(`source:      ${plan.source}`);
        console.log(`destination: ${plan.destination}${plan.existing ? " (an installed copy will be replaced)" : ""}`);
        console.log(`files:       ${plan.files} file(s), ${bytes(plan.bytes)}`);
        for (const warning of plan.warnings) console.log(`note:        ${warning}`);
        console.log("A plugin is a program this host runs when a task uses it; VicBot does not sandbox it.");
        if (plan.existing && values.force !== true) {
          console.log("\nAn installed copy exists. Nothing was installed; re-run with --force to replace it.");
          process.exitCode = 1;
          return;
        }
        if (!values.yes) {
          console.log("\nNothing was installed. Re-run with --yes to install.");
          process.exitCode = 1;
          return;
        }
        const r = installHarness(source, { force: values.force === true });
        const { approveManifest } = await import("./harness/registry");
        const { join } = await import("node:path");
        approveManifest(r.destination.endsWith(".json") ? r.destination : join(r.destination, "harness.json"));
        console.log(`\nInstalled ${r.id} at ${r.destination}. A running daemon loads it within a few seconds; otherwise it loads at the next start.`);
        return;
      }
      if (rest[0] === "remove") {
        localOnly("remove");
        const id = rest[1];
        if (!id) throw new Error("usage: vic harness remove <id> [--yes]");
        if (rest.length > 2) throw new Error(`unexpected argument "${rest[2]}"; usage: vic harness remove <id> [--yes]`);
        const { planHarnessRemove, removeHarness } = await import("./harness/install");
        const plan = planHarnessRemove(id);
        console.log(`Will archive ${plan.targets.join(", ")} under ${plan.archiveRoot}. Removal never deletes.`);
        if (plan.left.length) console.log(`Leaving ${plan.left.join(", ")} in place.`);
        if (!values.yes) {
          console.log("\nNothing was removed. Re-run with --yes to remove.");
          process.exitCode = 1;
          return;
        }
        const r = removeHarness(id);
        console.log(`Archived ${r.id} to ${r.archiveTo}. A running daemon unloads it within a few seconds; running tasks finish on it.`);
        return;
      }
      if (rest[0] === "enable" || rest[0] === "disable") {
        const id = rest[1];
        if (!id || rest.length > 2) throw new Error(`usage: vic harness ${rest[0]} <id>`);
        const r = await call<HarnessMeta & { disabled: string[]; added: string[]; removed: string[]; pending: string[] }>(`/v1/harness/${encodeURIComponent(id)}/${rest[0]}`, {});
        printHarnessMeta(r);
        if (r.removed.length) console.log(`\nUnloaded ${r.removed.join(", ")}.`);
        if (r.added.length) console.log(`\nLoaded ${r.added.join(", ")}.`);
        if (r.pending.includes(id)) console.log(`\n${id} was changed or never allowed; answer its plugin card to load it.`);
        if (r.disabled.length) console.log(`Disabled: ${r.disabled.join(", ")}`);
        return;
      }
      if (rest[0] === "reload") {
        if (rest.length > 1) throw new Error(`unexpected argument "${rest[1]}"; usage: vic harness reload`);
        const m = await call<HarnessMeta & { reloadedAt: number }>("/v1/harness/reload", {});
        printHarnessMeta(m);
        console.log(`\nReloaded ${(m.harness ?? m.harnesses ?? []).length} harness(es).`);
        return;
      }
      if (rest[0] === "dirs") {
        if (rest.length > 1) throw new Error(`unexpected argument "${rest[1]}"; usage: vic harness dirs`);
        const { harnessDirs } = await import("./harness/registry");
        for (const d of harnessDirs()) console.log(d);
        return;
      }
      if (rest[0] === "list") {
        if (rest.length > 1) throw new Error(`unexpected argument "${rest[1]}"; usage: vic harness list`);
        const view = await call<HarnessMeta>("/v1/meta");
        printHarnessMeta(view);
        return;
      }
      if (rest[0] === "check") {
        const target = rest[1];
        if (!target) throw new Error("usage: vic harness check <dir|manifest.json|id> [--no-run] [--timeout ms] [--json]");
        if (rest.length > 2) throw new Error(`unexpected argument "${rest[2]}"; usage: vic harness check <dir|manifest.json|id> [--no-run] [--timeout ms] [--json]`);
        const { checkHarness } = await import("./harness/check");
        const timeoutMs = values.timeout === undefined ? undefined : Number(values.timeout);
        if (timeoutMs !== undefined && !Number.isFinite(timeoutMs)) throw new Error(`--timeout must be a number of milliseconds, got "${values.timeout}"`);
        const r = await checkHarness(target, { run: !values["no-run"], timeoutMs });
        if (values.json) {
          console.log(JSON.stringify(r, null, 2));
          process.exitCode = r.ok ? 0 : 1;
          return;
        }
        if (r.manifestPath) console.log(`${r.id ?? target}${r.name ? ` — ${r.name}` : ""}\n${r.manifestPath}`);
        for (const step of r.steps) console.log(`${step.ok ? "✓" : "✗"} ${step.name.padEnd(8)} ${step.detail}`);
        console.log(r.ok ? "\nConformance check passed." : "\nConformance check failed.");
        process.exitCode = r.ok ? 0 : 1;
        return;
      }
      if (rest[0]) throw new Error(`unknown harness command "${rest[0]}"; try list, dirs, init, add, remove, check or reload`);
      const m = await call<HarnessMeta>("/v1/meta");
      printHarnessMeta(m);
      return;
    }
    case "browser": {
      const id = rest[0];
      if (!id) {
        const view = await call<{ enabled: boolean; maxSessions: number; sessions: { taskId: string; headful: boolean; url: string | null; lastUsed: number }[] }>("/v1/browser");
        console.log(view.enabled ? `browser capability on · ${view.sessions.length}/${view.maxSessions} session(s)` : "Ego-Lite unavailable or browser capability disabled");
        for (const s of view.sessions) console.log(`  #${s.taskId} · ${s.headful ? "headful" : "headless"} · ${s.url ?? "no page yet"} · idle ${Math.round((Date.now() - s.lastUsed) / 1000)}s`);
        return;
      }
      const setting = rest[1];
      if (setting === "headless") throw new Error("Ego-Lite is always visible. Use on or off.");
      if (setting === "on" || setting === "off" || setting === "headful") {
        const enabled = setting !== "off";
        const mode = enabled ? "headful" : undefined;
        const r = await call<{ task: Task }>(`/v1/tasks/${id}/browser`, { enabled, ...(mode ? { mode } : {}) });
        console.log(`browser ${enabled ? "enabled" : "disabled"} for #${r.task.id}${mode ? ` (${mode})` : ""}`);
        return;
      }
      if (!setting) throw new Error("usage: vic browser <task> on|off | <command> [args]");
      const r = await call<{ text?: string }>(`/v1/browser/${setting}`, { ...browserBody(setting, rest.slice(2)), taskId: id });
      console.log(r.text ?? "(done)");
      return;
    }
    case "wecom-kf": {
      const action = rest[0] ?? "status";
      const path = "/v1/wecom-kf/pair";
      if (rest.length > 1 || !["pair", "status", "unbind"].includes(action)) throw new Error("用法：vicbot wecom-kf pair|status|unbind");
      const url = process.env.VICBOT_URL ? base() : (await import("./daemon/control")).localDaemonUrl();
      if (action === "pair") {
        const offer = await call<{ url: string; expiresAt: number }>(path, undefined, "POST", url);
        if (values.json) console.log(JSON.stringify(offer));
        else {
          const QRCode = (await import("qrcode")).default;
          if (process.stdout.isTTY) console.log(await QRCode.toString(offer.url, { type: "terminal", small: true }));
          console.log(`请用微信扫一扫，或在手机上打开客服链接。绑定有效期 5 分钟。\n${offer.url}`);
        }
      } else if (action === "unbind") {
        const status = await call<{ bound: boolean }>(path, undefined, "DELETE", url);
        console.log(values.json ? JSON.stringify(status) : "微信客服已解绑，未使用的绑定链接已失效。");
      } else {
        const status = await call<{ enabled: boolean; bound: boolean; expiresAt: number | null; syncProblem?: 95011 | 95012 | "unavailable" }>(path, undefined, "GET", url);
        const pairing = !status.enabled ? "微信客服尚未配置。" : status.expiresAt ? "等待微信扫码绑定。" : status.bound ? "微信客服已绑定。" : "尚未绑定。运行 vicbot wecom-kf pair 获取二维码。";
        const sync = status.syncProblem === 95011 ? "消息同步失败（95011），请检查企业微信中获授权自建应用的 Secret。"
          : status.syncProblem === 95012 ? "消息同步失败（95012），请检查独立版微信客服 Secret。"
          : status.syncProblem ? "消息同步失败，请检查网络、代理和客服配置。" : "";
        console.log(values.json ? JSON.stringify(status) : pairing + sync);
      }
      return;
    }
    case "service": {
      const sub = rest[0] ?? "print";
      if (!["print", "install", "status", "uninstall"].includes(sub)) {
        throw new Error("usage: vic service print|install|status|uninstall [--platform linux|macos|windows] [--out file] [--yes] [--force-platform]");
      }
      const { parsePlatform, serviceConfig, serviceCommands, installService, statusService, uninstallService, platformMismatch, currentPlatform, redactSecrets } = await import("./service");
      const platform = parsePlatform(values.platform);
      const out = values.out ? resolve(values.out) : undefined;
      const cfg = serviceConfig(platform, { outPath: out });
      if (sub !== "print") {
        const mismatch = platformMismatch(platform, values["force-platform"] === true);
        if (mismatch) throw new Error(mismatch);
        const action = sub as "install" | "status" | "uninstall";
        const commands = serviceCommands(platform, cfg, action);
        console.log(`${action} plan`);
        console.log(`  platform: ${platform} (host ${currentPlatform()})`);
        console.log(`  definition: ${cfg.path}`);
        console.log(`  data: ${cfg.home} (preserved)`);
        for (const command of commands) {
          console.log(`  ${command.optional ? "optional " : ""}${command.argv.join(" ")}`);
        }
        if (action !== "status" && !values.yes) {
          console.log(`\nNothing was ${action === "install" ? "installed" : "removed"}. Re-run with --yes to ${action === "install" ? "install" : "uninstall"}.`);
          process.exitCode = 1;
          return;
        }
        if (action === "status") {
          const result = await statusService(platform, { outPath: out });
          console.log(`\nstate: ${result.state}${result.managerMissing ? " (service manager unavailable)" : ""}`);
          return;
        }
        if (action === "install") {
          const result = await installService(platform, { outPath: out });
          for (const step of result.results) {
            const mark = step.code === 0 ? "ok" : step.command.optional ? "warning" : "failed";
            console.log(`\n${mark}: ${step.command.description}`);
            if (step.code !== 0) {
              const detail = redactSecrets(step.stderr).trim();
              if (detail) console.log(`  ${detail.slice(0, 500)}`);
            }
          }
          console.log(`\n${result.ok ? "installed" : "definition written, but registration did not finish"}: ${cfg.path}`);
          if (!result.ok) process.exitCode = 1;
          return;
        }
        const result = await uninstallService(platform, { outPath: out });
        for (const step of result.results) {
          const mark = step.code === 0 ? "ok" : result.retained ? "failed" : "warning";
          console.log(`\n${mark}: ${step.command.description}`);
          if (step.code !== 0) {
            const detail = redactSecrets(step.stderr).trim();
            if (detail) console.log(`  ${detail.slice(0, 500)}`);
          }
        }
        if (result.retained) {
          console.log(`\ndefinition retained: ${cfg.path}`);
          console.log("the service manager did not confirm that the service stopped or was absent; retry uninstall after fixing it");
          process.exitCode = 1;
        } else {
          console.log(`\n${result.removed ? "removed" : "not present"}: ${cfg.path}`);
          if (!result.ok) process.exitCode = 1;
        }
        console.log(`preserved: ${cfg.home}`);
        return;
      }
      if (out) {
        mkdirSync(dirname(out), { recursive: true });
        writeFileSync(out, cfg.content);
        // The generated file may carry bridge credentials; do not leave it world-readable.
        if (process.env.VICBOT_TELEGRAM_TOKEN || process.env.VICBOT_WECHAT_TOKEN || process.env.VICBOT_WECHAT_AES_KEY || process.env.VICBOT_WECHAT_APP_SECRET) {
          chmodSync(out, 0o600);
        }
        console.log(`wrote ${out}`);
      } else {
        process.stdout.write(cfg.content);
      }
      console.error(`\ninstall:   ${cfg.install}\nuninstall: ${cfg.uninstall}\n${cfg.notes.map((n) => `note: ${n}`).join("\n")}`);
      return;
    }
    case "update": {
      const sub = rest[0] ?? "check";
      if (rest.length > 1 || (sub !== "check" && sub !== "apply" && sub !== "install")) throw new Error("usage: vic update [check|apply|install]");
      type Status = { supported: boolean; channel?: "git" | "release"; problem: string | null; upstream: string | null; current: string | null; latest: string | null; behind: number; ahead: number; dirty: boolean; commits: string[]; releaseUrl?: string | null };
      type Install = { phase: string; kind: string; asset: string | null; version: string | null; bytes: number; total: number | null; verified: string | null; message: string | null; problem: string | null };
      if (sub === "install") {
        // Downloading a published release: the phases are printed as they change, then the daemon
        // restarts on its own, so the last line is what a person reads.
        const started = await call<{ install: Install | null }>("/v1/update/install", { action: "start", allowUnverified: values["allow-unverified"] === true });
        let seen = "";
        const show = (i: Install | null): string => {
          if (!i) return "";
          const line =
            i.phase === "failed"
              ? `Not installed: ${i.problem ?? "unknown reason"}`
              : i.phase === "downloading"
                ? `Downloading ${i.asset ?? ""} ${(i.bytes / 1048576).toFixed(1)}${i.total ? ` / ${(i.total / 1048576).toFixed(1)}` : ""} MB`
                : i.phase === "verifying"
                  ? "Verifying the published SHA-256"
                  : i.phase === "self-test"
                    ? "Checking that the download runs"
                    : i.phase === "installing"
                      ? `Installing ${i.version ?? ""}`
                      : i.phase === "restarting"
                        ? `Installed ${i.version ?? ""}; the daemon is restarting`
                        : i.phase === "staged"
                          ? `${i.asset ?? "The installer"} is open; the system installer takes over`
                          : i.phase === "done"
                            ? `Installed ${i.version ?? ""}; restart the daemon to run it`
                            : i.phase === "cancelled"
                              ? "Cancelled; nothing changed"
                              : "Checking the release";
          if (line !== seen) {
            seen = line;
            console.log(line);
          }
          return i.phase;
        };
        show(started.install);
        for (let i = 0; i < 900; i += 1) {
          await Bun.sleep(700);
          const view = await call<{ install: Install | null }>("/v1/update").catch(() => null);
          if (!view) break;
          const phase = show(view.install);
          if (phase === "failed" || phase === "done" || phase === "staged" || phase === "cancelled") {
            if (phase === "failed") process.exitCode = 1;
            return;
          }
          if (phase === "restarting") return;
        }
        return;
      }
      if (sub === "apply") {
        const r = await call<{ ok: boolean; message: string }>("/v1/update/apply", {});
        console.log(r.ok ? `${r.message} The daemon is restarting.` : `Not updated: ${r.message}`);
        if (!r.ok) process.exitCode = 1;
        return;
      }
      const { status: s, blocked } = await call<{ status: Status; blocked: string | null }>("/v1/update/check", {});
      if (values.json) return console.log(JSON.stringify({ ...s, blocked }, null, 2));
      if (!s.supported || s.problem) {
        console.log(`Cannot check for updates: ${s.problem}`);
        return;
      }
      if (!s.behind) {
        console.log(s.channel === "release" ? `Up to date (${s.current}).` : `Up to date with ${s.upstream} (${s.current}).`);
        return;
      }
      if (s.channel === "release") {
        // A release is not fast-forwarded: it is downloaded and installed, or handed to the OS. Which
        // one depends on this host, so ask rather than guess.
        console.log(`New release ${s.latest} (current ${s.current}).`);
        if (s.releaseUrl) console.log(`  ${s.releaseUrl}`);
        for (const c of s.commits.slice(0, 4)) console.log(`  ${c}`);
        type Host = { kind: string; problem: string | null; binaryAsset: string | null };
        const host = await call<{ host: Host }>("/v1/update").then((view) => view.host).catch(() => null);
        if (!host || host.kind === "none" || host.problem) {
          console.log(`\nThis host cannot install it automatically${host?.problem ? `: ${host.problem}` : ""}. Download it from the release page.`);
          return;
        }
        console.log(
          host.kind === "binary"
            ? "\nRun `vic update install` to download it, check it, replace this program and restart."
            : "\nRun `vic update install` to download and open the installer.",
        );
        return;
      }
      console.log(`${s.behind} new commit(s) on ${s.upstream}: ${s.current} → ${s.latest}`);
      for (const c of s.commits) console.log(`  ${c}`);
      console.log(blocked ? `\nCannot apply now: ${blocked}.` : "\nRun `vic update apply` to fast-forward and restart.");
      return;
    }
    case "feedback": {
      if (!text) throw new Error("usage: vic feedback <text>");
      const r = await call<{ delivered: boolean; mailto: string | null; error: string | null }>("/v1/feedback", { text });
      if (r.delivered) console.log("Thanks, your feedback was sent.");
      else console.log(`Saved, but not sent from this host${r.error ? ` (${r.error})` : ""}. Open this link to send it from your mail app:\n${r.mailto}`);
      return;
    }
    case "telemetry": {
      const sub = rest[0] ?? "status";
      if (rest.length > 1) throw new Error(`unexpected argument "${rest[1]}"; usage: vic telemetry [status|on|off|preview]`);
      type Status = { enabled: boolean | null; active: boolean; blocked: boolean; configured: boolean; installId: string; lastSentAt: number | null };
      if (sub === "on" || sub === "off") {
        const s = await call<Status>(`/v1/telemetry/${sub === "on" ? "enable" : "disable"}`, {});
        console.log(sub === "on" ? "Usage statistics: on." : "Usage statistics: off. Nothing more will be sent.");
        if (sub === "on" && s.blocked) console.log("DO_NOT_TRACK=1 or VICBOT_TELEMETRY=0 is set in the daemon's environment, so nothing is sent anyway.");
        if (sub === "on" && !s.configured) console.log("No telemetry endpoint is configured (VICBOT_TELEMETRY_URL), so nothing is sent yet.");
        return;
      }
      const view = await call<Status & { preview: unknown }>("/v1/telemetry");
      if (sub === "preview") {
        console.log(JSON.stringify(view.preview, null, 2));
        return;
      }
      if (sub !== "status") throw new Error("usage: vic telemetry [status|on|off|preview]");
      if (values.json) {
        console.log(JSON.stringify(view, null, 2));
        return;
      }
      const answer = view.enabled === null ? "not asked yet" : view.enabled ? "on" : "off";
      console.log(`usage statistics: ${answer}${view.blocked ? " (blocked by DO_NOT_TRACK / VICBOT_TELEMETRY=0)" : ""}${view.configured ? "" : " (no endpoint configured)"}`);
      console.log(`install id:       ${view.installId}`);
      console.log(`last sent:        ${view.lastSentAt ? new Date(view.lastSentAt).toLocaleString() : "never"}`);
      console.log("`vic telemetry preview` prints the exact next report.");
      return;
    }
    case "doctor": {
      if (rest[0]) throw new Error(`unexpected argument "${rest[0]}"`);
      if (values.platform || values["force-platform"]) {
        throw new Error("vic doctor checks this host; use --out to name a custom service definition");
      }
      const { doctor, formatDoctor } = await import("./doctor");
      const servicePath = values.out ? resolve(values.out) : undefined;
      const report = await doctor({ url: base(), token: TOKEN, servicePath });
      console.log(values.json ? JSON.stringify(report, null, 2) : formatDoctor(report));
      if (!report.summary.healthy) process.exitCode = 1;
      return;
    }
    case "isolation": {
      if (rest.length) throw new Error(`unexpected argument "${rest[0]}"`);
      const { isolationReport } = await import("./harness/isolation");
      const { piAgentDir } = await import("./harness/pi");
      const report = isolationReport({ agentDir: piAgentDir() });
      if (values.json) {
        console.log(JSON.stringify(report, null, 2));
        if (report.config.problem) process.exitCode = 1;
        return;
      }
      console.log(`mode      ${report.config.mode} (VICBOT_ISOLATION) · network ${report.config.network} (VICBOT_ISOLATION_NETWORK) · backend ${report.config.backend} (VICBOT_ISOLATION_BACKEND)`);
      console.log(`platform  ${report.platform}/${report.arch}`);
      console.log(`backend   ${report.available ? `${report.backend} · ${report.detail} (${report.durationMs} ms)` : `unavailable · ${report.detail}`}`);
      const egress = report.modelEgress.endpoints.length
        ? `${report.modelEgress.endpoints.map((e) => `${e.host}:${e.port}`).join(", ")} (${report.modelEgress.source})`
        : "none declared; outbound stays on port 443";
      console.log(`egress    ${egress}`);
      for (const row of report.policies) {
        console.log(`${row.sandbox.padEnd(20)}enforced: ${row.enforced.join(", ") || "nothing"}${row.notEnforced.length ? ` · not enforced: ${row.notEnforced.join(", ")}` : ""}`);
      }
      if (report.config.problem) {
        console.log(`problem   ${report.config.problem}`);
        process.exitCode = 1;
      }
      return;
    }
    case "version":
      console.log(`VicBot ${VERSION} · bun ${Bun.version} · ${process.platform}/${process.arch}`);
      return;
    case "templates": {
      if (rest[0] === "reseed") {
        const { reseed } = await import("./templates");
        const row = reseed(rest[1] as never);
        console.log(`${row.role} v${row.version} ${row.hash} is now active (restart the server to pick it up)`);
        return;
      }
      for (const t of await call<TemplateRow[]>("/v1/templates")) console.log(`${t.role.padEnd(8)} v${t.version} ${t.hash} ${t.status.padEnd(9)} ${t.passes}/${t.runs} passed${t.note ? ` · ${t.note}` : ""}`);
      return;
    }
    case 'goals': {
      const [op='list',arg]=rest;
      if(!daemonIsLocal(base()) || process.env.VICBOT_TASK_ID || process.env.VICBOT_RUN_ID) throw Error('Use the local host outside a worker');
      if(op==='list')console.log(JSON.stringify(await call('/v1/objectives'),null,2));
      else if(op==='history'&&arg)console.log(JSON.stringify(await call('/v1/objectives?history='+encodeURIComponent(arg)),null,2));
      else if(op==='apply'&&arg)console.log(JSON.stringify(await call('/v1/objectives',JSON.parse(readFileSync(arg,'utf8'))),null,2));
      else throw Error('Use vic goals list | history ID | apply FILE');
      return;
    }
    case 'followup': {
      const [cmd,value,time]=rest;
      let patch:Record<string,unknown>|undefined;
      if (cmd==='due' && value && time) {
        const due=time==='clear'?null:Date.parse(time);
        if(due!==null && !Number.isFinite(due)) throw Error('Invalid deadline');
        patch={task:value,due};
      } else if(cmd==='snooze' && value && Number.isFinite(Number(value)) && Number(value)>=0) {
        patch={snoozeUntil:Number(value)?Date.now()+Math.round(Number(value)*3600000):0};
      } else if(cmd==='ego' && ['on','off'].includes(value??'')) patch={egoFallback:value==='on'};
      else if(cmd && ['off','low','standard','high'].includes(cmd)) patch={level:cmd};
      else if(cmd && cmd!=='status') throw Error('See vic help for followup options');
      console.log(JSON.stringify(await call('/v1/followups',patch,patch?'PUT':'GET'),null,2));
      return;
    }
    case "watch": {
      const sub = rest[0] ?? "ls";
      if (sub === "ls" || sub === "list") {
        const { watches, timeZone } = await call<{ watches: WatchView[]; timeZone: string }>("/v1/watches");
        if (!watches.length) return console.log("No watches. Add one with: vic watch add \"<question>\" --weekly --at 09:00");
        for (const w of watches) printWatch(w);
        console.log(`\nTimes use the host clock (${timeZone}).`);
        return;
      }
      if (sub === "add") {
        const goal = rest.slice(1).join(" ").trim();
        if (!goal) throw new Error("usage: vic watch add <question> --daily|--weekly [--at 09:00] [--weekday mon] [--telegram]");
        if (values.daily === values.weekly) throw new Error("choose exactly one of --daily or --weekly");
        const w = await call<Watch>("/v1/watches", {
          goal,
          cadence: values.daily ? "daily" : "weekly",
          at: values.at ?? "09:00",
          weekday: values.weekday ?? "mon",
          delivery: values.telegram ? "telegram" : "none",
        });
        console.log("Added.");
        printWatch(w);
        return;
      }
      if (sub === "sources" || sub === "memory") {
        const id = rest[1];
        if (!id) throw new Error("usage: vic watch sources <id>");
        const m = await call<WatchSourceMemory>(`/v1/watches/${id}/sources`);
        console.log(m.summary);
        for (const s of m.sources) {
          const state = s.current ? (s.newThisRun ? "new" : s.returned ? "returned" : "cited") : `absent ${s.missed}`;
          const firstLast = s.firstTaskId === s.lastTaskId ? `#${s.firstTaskId}` : `#${s.firstTaskId}→#${s.lastTaskId}`;
          console.log(`${state.padEnd(10)} ${`${s.seen}/${m.runs}`.padStart(5)}  ${firstLast.padEnd(18)}  ${s.url}`);
        }
        if (m.truncated) console.log(`Showing ${m.sources.length} of ${m.distinct}; the counts above cover all.`);
        return;
      }
      if (sub === "telegram") {
        const id = rest[1];
        const on = rest[2];
        if (!id || (on !== "on" && on !== "off")) throw new Error("usage: vic watch telegram <id> on|off");
        printWatch(await call<Watch>(`/v1/watches/${id}/delivery`, { delivery: on === "on" ? "telegram" : "none" }));
        return;
      }
      if (sub === "pause" || sub === "resume" || sub === "rm" || sub === "delete") {
        if (!rest[1]) throw new Error(`usage: vic watch ${sub} <id>`);
        if (sub === "rm" || sub === "delete") {
          const r = await call<{ removed: boolean }>(`/v1/watches/${rest[1]}/delete`, {});
          console.log(r.removed ? "Removed. A run already in flight is not cancelled." : "No such watch.");
          return;
        }
        printWatch(await call<Watch>(`/v1/watches/${rest[1]}/${sub}`, {}));
        return;
      }
      throw new Error("usage: vic watch ls|add|sources|pause|resume|telegram|rm");
    }
    case "digest": {
      const sub = rest[0] ?? "ls";
      const digest = await import("./answer/research-digest");
      if (sub === "ls" || sub === "list") {
        const access = await digestAccess();
        const views = await digestViews(access);
        if (values.json) {
          console.log(JSON.stringify(views, null, 2));
          return;
        }
        if (!views.length) {
          console.log("No local research digests. Preview one with: vic digest preview weekly --at 09:00");
          return;
        }
        for (const view of views) printDigestView(view);
        return;
      }
      if (sub === "show") {
        const id = digestId(rest[1]);
        const host = await digestAccess();
        let read = digest.readResearchDigest(id, host);
        // A project digest was authorized under its project conversation's grant, not the host
        // grant. Re-read under that current project grant; digestAccess throws when the conversation
        // is gone, cancelled or merged, so show fails closed instead of falling back to host scope.
        if (read.subscription.project) {
          const projectAccess = await digestAccess(read.subscription.project, read.subscription.contextTask);
          read = digest.readResearchDigest(id, projectAccess);
        }
        const latest = read.digests[0];
        if (values.json) {
          console.log(JSON.stringify(read, null, 2));
          return;
        }
        printDigestView({ subscription: read.subscription, authorization: read.authorization, due: false, lastDigest: latest ?? null });
        if (!latest) {
          if (read.subscription.lastDigestId) {
            console.log("\nA digest exists, but its body is not readable under the current authorization. Preview and subscribe again after the grant is restored.");
          } else {
            console.log("\nNo digest has been generated for this subscription yet.");
          }
          return;
        }
        console.log(`\n#${latest.id} · ${latest.period} · ${new Date(latest.periodStart).toLocaleDateString()} → ${new Date(latest.periodEnd).toLocaleDateString()} · ${latest.counts.facts} fact(s) · ${latest.counts.items} item(s)`);
        console.log(latest.text);
        if (latest.evidenceIds.length) console.log(`\nEvidence refs: ${latest.evidenceIds.join(", ")}`);
        if (latest.itemKeys.length) console.log(`Item refs: ${latest.itemKeys.join(", ")}`);
        if (read.digests.length > 1) {
          console.log(`\n${read.digests.length - 1} older digest(s) retained locally:`);
          for (const older of read.digests.slice(1)) {
            console.log(`- #${older.id} · ${older.period} · ${new Date(older.periodStart).toLocaleDateString()} → ${new Date(older.periodEnd).toLocaleDateString()} · ${older.counts.facts} fact(s)`);
          }
        }
        return;
      }
      if (sub === "pause" || sub === "resume" || sub === "revoke" || sub === "rm") {
        const id = digestId(rest[1]);
        const host = await digestAccess();
        const current = digest.readResearchDigest(id, host).subscription;
        let readAccess = host;
        if (sub === "pause" || sub === "revoke" || sub === "rm") {
          // Management stays available through the host grant even after a permission change. Try
          // the project grant only for a readable display, never for the management decision.
          if (current.project) {
            try {
              readAccess = await digestAccess(current.project, current.contextTask);
            } catch {}
          }
          if (sub === "pause") digest.pauseResearchDigest(id, host);
          else digest.revokeResearchDigest(id, host);
        } else {
          const access = await digestAccess(current.project, current.contextTask);
          digest.resumeResearchDigest(id, access);
          readAccess = access;
        }
        const read = digest.readResearchDigest(id, readAccess);
        if (values.json) {
          console.log(JSON.stringify(read, null, 2));
          return;
        }
        printDigestView({ subscription: read.subscription, authorization: read.authorization, due: false, lastDigest: read.digests[0] ?? null });
        return;
      }
      if (sub === "preview" || sub === "subscribe") {
        const access = await digestAccess(values.project ?? null);
        const period = digestPeriod(rest[1]);
        const input = {
          period,
          at: values.at ?? "09:00",
          weekday: values.weekday,
          day: values.day,
          project: values.project ?? null,
          language: values.zh ? ("zh" as const) : ("en" as const),
        };
        const preview = digest.previewResearchDigest(input, access);
        if (sub === "subscribe" && values.authorize) {
          const subscription = digest.subscribeResearchDigest(input, access, values.authorize);
          const view = (await digestViews(access)).find((candidate) => candidate.subscription.id === subscription.id) ?? {
            subscription,
            authorization: { state: "current" as const, reason: null },
            due: false,
            lastDigest: null,
          };
          if (values.json) {
            console.log(JSON.stringify({ subscription, view }, null, 2));
            return;
          }
          console.log(`Subscribed locally as #${subscription.id}.`);
          printDigestView(view);
          console.log("\nScheduled reminders stay local. Generate with: vic digest generate " + subscription.id);
          return;
        }
        if (values.json) {
          console.log(JSON.stringify(preview, null, 2));
          return;
        }
        printDigestPreview(preview);
        console.log("\nNo subscription was created. Re-run with --authorize " + preview.authorization + " to create it on this host.");
        return;
      }
      if (sub === "generate" || sub === "run") {
        const id = digestId(rest[1]);
        const host = await digestAccess();
        const current = digest.readResearchDigest(id, host).subscription;
        const access = await digestAccess(current.project, current.contextTask);
        const generation: ResearchDigestGeneration = await digest.generateResearchDigest(id, access);
        if (values.json) {
          console.log(JSON.stringify(generation, null, 2));
          return;
        }
        console.log(generation.deduped
          ? `No change since digest #${generation.digest.id}; nothing new was written.`
          : `Generated local digest #${generation.digest.id}. No message was sent.`);
        console.log(`\n${generation.digest.text}`);
        return;
      }
      throw new Error("usage: vic digest ls|preview|subscribe|show|generate|pause|resume|revoke");
    }
    case "memory": {
      const parts = text.trim().split(/\s+/).filter(Boolean);
      if (parts[0] === "forget") {
        const kinds = ["note", "knowledge-node", "knowledge-edge", "source", "wiki", "conversation"] as const;
        const kind = parts[1];
        const id = parts[2];
        if (!kind || !id || !(kinds as readonly string[]).includes(kind)) {
          throw new Error("usage: vic memory forget <note|knowledge-node|knowledge-edge|source|wiki|conversation> <id> [--confirm <digest>]");
        }
        const preview = await call<{ digest: string; notes: unknown[]; knowledge: unknown[]; invalidated: unknown[]; wiki: unknown[]; sessions: unknown[]; tasks: unknown[]; files: unknown[]; external: string[] }>(
          `/v1/memory/forget?kind=${encodeURIComponent(kind)}&id=${encodeURIComponent(id)}`,
        );
        const confirmAt = parts.indexOf("--confirm");
        if (confirmAt < 0) {
          console.log(`Would remove ${preview.notes.length} note(s), ${preview.knowledge.length} knowledge object(s), ${preview.wiki.length} wiki page(s), ${preview.sessions.length} session(s); ${preview.invalidated.length} related object(s) would lose this source.`);
          console.log(`Digest: ${preview.digest}`);
          console.log("This cannot be undone. Re-run with --confirm <digest> to execute.");
          for (const line of preview.external) console.log(`- external: ${line}`);
          return;
        }
        const digest = parts[confirmAt + 1];
        if (!digest) throw new Error("usage: vic memory forget ... --confirm <digest>");
        const report = await call<{ removed: Record<string, number>; errors: string[]; external: string[] }>("/v1/memory/forget", {
          kind,
          id,
          digest,
          confirm: true,
        });
        console.log(`Removed ${report.removed.notes ?? 0} note(s), ${report.removed.knowledge ?? 0} knowledge object(s), ${report.removed.wiki ?? 0} wiki page(s), ${report.removed.sessions ?? 0} session(s), ${report.removed.files ?? 0} local path(s).`);
        for (const error of report.errors) console.log(`warning: ${error}`);
        for (const line of report.external) console.log(`- external: ${line}`);
        return;
      }
      if (text.trim()) {
        const r = await call<MemorySearchView>(`/v1/memory/search?q=${encodeURIComponent(text)}`);
        console.log(`Index ${r.index.status} · ${r.index.notes} note(s) · ${r.index.chunks} chunk(s)`);
        if (!r.hits.length) {
          console.log("No long-term note matched.");
          return;
        }
        for (const h of r.hits) {
          const from = h.source ? ` · from #${h.source}` : "";
          const when = h.updated ? ` · ${h.updated.slice(0, 10)}` : "";
          const part = h.whole ? "whole note" : `chunk ${h.ord + 1}/${h.chunks}`;
          console.log(`\n${h.key} [${h.subject}]${from}${when}\n${part} · ${h.why}\n${h.excerpt}`);
        }
        return;
      }
      const r = await call<MemoryView>("/v1/memory");
      console.log(`Index ${r.index.status} · ${r.index.notes} note(s) · ${r.index.chunks} chunk(s) · ${r.index.backend}`);
      console.log(r.catalog);
      return;
    }
    case "profile": {
      const r = text.trim() ? await event<{ text: string }>({ type: "profile", text }) : await call<{ text: string }>("/v1/profile");
      console.log(r.text || "(empty) Set it with: vic profile \"I work at a university in Hong Kong…\"");
      return;
    }
    case "keeper":
      console.log(JSON.stringify(await event({ type: "keeper" }), null, 2));
      return;
    default:
      throw new Error(`未知命令「${cmd}」。运行 vicbot help 查看用法。`);
  }
}

main(process.argv.slice(2)).catch((err: Error & { exitCode?: number }) => {
  console.error(err.message);
  process.exit(err.exitCode ?? 1);
});
