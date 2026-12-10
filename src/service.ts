import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { COMPILED, HOST, HOME, PORT, ROOT, VERSION } from "./config";
import { OUTLOOK_ENV_KEYS } from "./outlook";
import { TRANSCRIPTION_ENV_KEYS } from "./transcribe";
import { UPDATE_ENV_KEYS } from "./update";
import { WECHAT_ENV_KEYS } from "./wechat-config";
import { WECOM_ENV_KEYS } from "./wecom-kf-config";
import { WEIXIN_BOT_ENV_KEYS } from "./weixin-bot-config";

export type ServicePlatform = "linux" | "macos" | "windows";

export function currentPlatform(): ServicePlatform {
  return process.platform === "darwin" ? "macos" : process.platform === "win32" ? "windows" : "linux";
}

export function parsePlatform(value: string | undefined): ServicePlatform {
  const p = (value ?? currentPlatform()).toLowerCase();
  if (p === "linux" || p === "windows") return p;
  if (p === "macos" || p === "darwin" || p === "mac") return "macos";
  if (p === "win32" || p === "win") return "windows";
  throw new Error(`unknown platform ${value}; use linux, macos or windows`);
}

/** The service-manager location used by `service print` when no --out is given. */
export function defaultServicePath(platform: ServicePlatform, user = homedir()): string {
  if (platform === "linux") return join(user, ".config/systemd/user/vicbot.service");
  if (platform === "macos") return join(user, "Library/LaunchAgents/com.vicbot.agent.plist");
  return join(user, "AppData", "Roaming", "VicBot", "vicbot-task.xml");
}

/**
 * The command a service manager runs. From a source checkout that is bun + the entry script;
 * from a compiled binary it is the binary itself. VICBOT_SERVICE_EXEC overrides the executable.
 * For source installs prefer the PATH entry for bun (a stable symlink) over process.execPath, which is
 * the versioned Cellar path that disappears on upgrade.
 */
export function launchCommand(): string[] {
  const override = process.env.VICBOT_SERVICE_EXEC;
  if (override) return [override, "serve"];
  const main = Bun.main ?? "";
  if (!COMPILED && /\.(ts|js|mjs)$/.test(main)) return [Bun.which("bun") ?? process.execPath, main, "serve"];
  return [process.execPath, "serve"];
}

export interface ServiceConfig {
  platform: ServicePlatform;
  /** Where the generated file belongs. */
  path: string;
  /** The daemon's data directory; install/uninstall never delete it. */
  home: string;
  content: string;
  /** The one-line install command, for the operator to run. Nothing is registered by this command. */
  install: string;
  uninstall: string;
  notes: string[];
}

export interface ServiceOptions {
  command?: string[];
  home?: string;
  host?: string;
  port?: number;
  /** The file the CLI actually writes, so install/uninstall point at it. */
  outPath?: string;
}

function xml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/** systemd expands % specifiers and $ variables in ExecStart; double them so paths stay literal. */
function systemdQuote(arg: string): string {
  const escaped = arg.replace(/\\/g, "\\\\").replace(/%/g, () => "%%").replace(/\$/g, () => "$$").replace(/"/g, '\\"');
  return /[\s"\\]/.test(arg) ? `"${escaped}"` : escaped;
}

function environmentQuote(value: string): string {
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

function windowsQuote(arg: string): string {
  return /[\s"]/.test(arg) ? `"${arg.replace(/"/g, '\\"')}"` : arg;
}

/** The environment a service manager cannot infer: the data directory, bind address, and PATH for probes. */
function serviceEnv(home: string, host: string, port: number): Record<string, string> {
  const env: Record<string, string> = { VICBOT_HOME: home, VICBOT_HOST: host, VICBOT_PORT: String(port) };
  if (process.env.PATH) env.PATH = process.env.PATH;
  // Include the optional remote-client settings so the daemon behaves like the shell it was generated from.
  const keys = [
    "VICBOT_ALLOWED_HOSTS",
    "VICBOT_PUBLIC_URL",
    "VICBOT_RELAY_SSH",
    "VICBOT_RELAY_URL",
    "VICBOT_RELAY_PORT",
    "VICBOT_RELAY_IDENTITY",
    "VICBOT_MARKET_URL",
    "VICBOT_MARKET_ALLOW_HTTP",
    "VICBOT_TELEGRAM_TOKEN",
    "VICBOT_TELEGRAM_CHATS",
    "VICBOT_TELEGRAM_API",
    ...WECHAT_ENV_KEYS,
    ...WECOM_ENV_KEYS,
    ...WEIXIN_BOT_ENV_KEYS,
    ...UPDATE_ENV_KEYS,
    ...TRANSCRIPTION_ENV_KEYS,
    ...OUTLOOK_ENV_KEYS,
  ];
  for (const key of keys) {
    const value = process.env[key];
    if (value) env[key] = value;
  }
  return env;
}

/** A compiled binary's import.meta.dir is /$bunfs, which does not exist outside the executable. */
function workingDirectory(home: string): string {
  return COMPILED ? home : ROOT;
}

export function serviceConfig(platform: ServicePlatform, opts: ServiceOptions = {}): ServiceConfig {
  const command = opts.command ?? launchCommand();
  const home = opts.home ?? HOME;
  const host = opts.host ?? HOST;
  const port = opts.port ?? PORT;
  const logDir = join(home, "logs");
  const workdir = workingDirectory(home);
  const user = homedir();
  const env = serviceEnv(home, host, port);
  const secretNotes: string[] = [];
  if (process.env.VICBOT_TELEGRAM_TOKEN) secretNotes.push("The generated file contains your Telegram bot token; keep it readable only by you (chmod 600).");
  if (process.env.VICBOT_WECHAT_TOKEN || process.env.VICBOT_WECHAT_AES_KEY || process.env.VICBOT_WECHAT_APP_SECRET) {
    secretNotes.push("The generated file contains WeChat callback credentials; keep it readable only by you (chmod 600).");
  }
  if (process.env.VICBOT_WEIXIN_BOT_TOKEN) {
    secretNotes.push("The generated file contains a WeChat ClawBot token; keep it readable only by you (chmod 600).");
  }
  if (process.env.VICBOT_ASR_API_KEY || process.env.OPENAI_API_KEY) {
    secretNotes.push("The generated file contains a speech-provider API key; keep it readable only by you (chmod 600).");
  }

  if (platform === "linux") {
    const defaultPath = defaultServicePath("linux", user);
    const path = opts.outPath ?? defaultPath;
    const unit = basename(path).replace(/\.service$/, "");
    const envLines = Object.entries(env).map(([k, v]) => `Environment=${environmentQuote(`${k}=${v}`)}`).join("\n");
    const content = `[Unit]
Description=VicBot ${VERSION} personal agent daemon
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart=${command.map(systemdQuote).join(" ")}
${envLines}
WorkingDirectory=${workdir}
Restart=on-failure
RestartSec=3
KillMode=mixed
TimeoutStopSec=20
SyslogIdentifier=vicbot
StandardOutput=journal
StandardError=journal

[Install]
WantedBy=default.target
`;
    const install = path === defaultPath
      ? `systemctl --user daemon-reload && systemctl --user enable --now ${unit}`
      : `systemctl --user link "${path}" && systemctl --user daemon-reload && systemctl --user enable --now ${unit}`;
    return {
      platform,
      path,
      home,
      content,
      install,
      uninstall: `systemctl --user disable --now ${unit} && rm "${path}"`,
      notes: [
        "This is a user unit: it runs as you, with your harness credentials, and stops when your session ends unless lingering is on.",
        "For a headless box: loginctl enable-linger $USER (once).",
        "Logs: journalctl --user -u vicbot -f",
        "Restart=on-failure restarts crashes; a clean SIGTERM stop stays stopped.",
        "PATH is baked in; regenerate after moving the Bun install.",
        ...secretNotes,
      ],
    };
  }

  if (platform === "macos") {
    const label = "com.vicbot.agent";
    const defaultPath = defaultServicePath("macos", user);
    const path = opts.outPath ?? defaultPath;
    const args = command.map((a) => `    <string>${xml(a)}</string>`).join("\n");
    const envDict = Object.entries(env).map(([k, v]) => `    <key>${xml(k)}</key>\n    <string>${xml(v)}</string>`).join("\n");
    const content = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${label}</string>
  <key>ProgramArguments</key>
  <array>
${args}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
${envDict}
  </dict>
  <key>WorkingDirectory</key>
  <string>${xml(workdir)}</string>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>ThrottleInterval</key>
  <integer>5</integer>
  <key>StandardOutPath</key>
  <string>${xml(join(logDir, "vicbot.out.log"))}</string>
  <key>StandardErrorPath</key>
  <string>${xml(join(logDir, "vicbot.err.log"))}</string>
</dict>
</plist>
`;
    return {
      platform,
      path,
      home,
      content,
      install: `launchctl bootstrap gui/$(id -u) "${path}"`,
      uninstall: `launchctl bootout gui/$(id -u)/${label} && rm "${path}"`,
      notes: [
        `Create ${logDir} first; launchd writes the logs there.`,
        "KeepAlive restarts the daemon after a crash but not after a clean stop.",
        "PATH is baked in; regenerate after moving the Bun install or harness CLIs.",
        "Older macOS: launchctl load -w <path> / launchctl unload -w <path>.",
        ...secretNotes,
      ],
    };
  }

  const defaultPath = defaultServicePath("windows", user);
  const path = opts.outPath ?? defaultPath;
  const [exe, ...args] = command;
  const logFile = join(logDir, "vicbot.log");
  // Task Scheduler XML has no environment block and no redirection, so run through cmd with both.
  const setLine = Object.entries(env).map(([k, v]) => `set "${k}=${v}"`).join(" && ");
  const runLine = `"${exe!}" ${args.map(windowsQuote).join(" ")} >> "${logFile}" 2>&1`;
  const content = `<?xml version="1.0" encoding="UTF-8"?>
<Task version="1.4" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Description>VicBot ${VERSION} personal agent daemon</Description>
    <URI>\\VicBot</URI>
  </RegistrationInfo>
  <Triggers>
    <LogonTrigger>
      <Enabled>true</Enabled>
    </LogonTrigger>
  </Triggers>
  <Principals>
    <Principal id="Author">
      <LogonType>InteractiveToken</LogonType>
      <RunLevel>LeastPrivilege</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <AllowHardTerminate>true</AllowHardTerminate>
    <StartWhenAvailable>true</StartWhenAvailable>
    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>
    <AllowStartOnDemand>true</AllowStartOnDemand>
    <Enabled>true</Enabled>
    <Hidden>false</Hidden>
    <RunOnlyIfIdle>false</RunOnlyIfIdle>
    <WakeToRun>false</WakeToRun>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <Priority>7</Priority>
    <RestartOnFailure>
      <Interval>PT1M</Interval>
      <Count>999</Count>
    </RestartOnFailure>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>${xml(process.env.ComSpec ?? "cmd.exe")}</Command>
      <Arguments>${xml(`/d /s /c "${setLine} && ${runLine}"`)}</Arguments>
      <WorkingDirectory>${xml(workdir)}</WorkingDirectory>
    </Exec>
  </Actions>
</Task>
`;
  return {
    platform,
    path,
    home,
    content,
    install: `schtasks /Create /TN VicBot /XML "${path}" /F && schtasks /Run /TN VicBot`,
    uninstall: `schtasks /End /TN VicBot & schtasks /Delete /TN VicBot /F`,
    notes: [
      "This is a per-user scheduled task that starts at logon and restarts on failure; it is not a Windows service.",
      "For a true service, wrap the same command with WinSW or NSSM.",
      `Logs: ${logFile} (Task Scheduler history does not capture them).`,
      "Deterministic cmd/test checks currently run through /bin/sh, so on Windows use judge, file or human checks until the check runner gains a native shell.",
      "The task passes its environment through a cmd wrapper; paths containing % are not supported.",
      ...secretNotes,
    ],
  };
}

export type ServiceAction = "install" | "uninstall" | "status";

export interface ServiceCommand {
  argv: string[];
  description: string;
  /** A missing or unloaded service is a normal outcome for stop/start helpers. */
  optional?: boolean;
}

export interface ServiceRunResult {
  code: number;
  stdout: string;
  stderr: string;
}

export type ServiceRunner = (argv: string[]) => Promise<ServiceRunResult>;

export interface ServiceCommandResult {
  command: ServiceCommand;
  code: number;
  stderr: string;
}

export interface ServiceActionResult {
  config: ServiceConfig;
  results: ServiceCommandResult[];
  ok: boolean;
  /** True only when uninstall removed a generated definition file. */
  removed?: boolean;
  /** True when uninstall could not confirm the service stopped or was absent, so it kept the file. */
  retained?: boolean;
}

export type ServiceState = "installed" | "running" | "stopped" | "unknown";

export interface ServiceStatusResult {
  platform: ServicePlatform;
  path: string;
  home: string;
  state: ServiceState;
  /** The manager could not be executed; state is unknown rather than inferred from the file. */
  managerMissing: boolean;
}

const SERVICE_LABEL = "com.vicbot.agent";
const SERVICE_TASK = "VicBot";
const SECRET_ENV = [
  "VICBOT_TELEGRAM_TOKEN",
  "VICBOT_WECHAT_TOKEN",
  "VICBOT_WECHAT_AES_KEY",
  "VICBOT_WECHAT_APP_SECRET",
  "VICBOT_ASR_API_KEY",
  "OPENAI_API_KEY",
];

/** Keep command failures printable without echoing a token that a wrapper or manager copied into stderr. */
export function redactSecrets(value: string): string {
  let redacted = value;
  for (const key of SECRET_ENV) {
    const secret = process.env[key];
    if (secret && secret.length >= 4) redacted = redacted.split(secret).join("[redacted]");
  }
  return redacted;
}

function currentUid(): number {
  return typeof process.getuid === "function" ? process.getuid() : 0;
}

export function serviceUnitName(config: ServiceConfig): string {
  return basename(config.path).replace(/\.service$/, "") || "vicbot";
}

/**
 * The exact manager commands for one action. They are data, not shell strings: the caller can show
 * the plan first, and tests can supply a runner instead of touching the host's service manager.
 */
export function serviceCommands(platform: ServicePlatform, config: ServiceConfig, action: ServiceAction): ServiceCommand[] {
  if (platform === "linux") {
    const unit = serviceUnitName(config);
    const defaultPath = defaultServicePath("linux");
    if (action === "install") {
      const commands: ServiceCommand[] = [];
      if (config.path !== defaultPath) {
        // --force keeps a retry idempotent when the custom unit is already linked.
        commands.push({ argv: ["systemctl", "--user", "link", "--force", config.path], description: "link the unit file" });
      }
      commands.push({ argv: ["systemctl", "--user", "daemon-reload"], description: "reload systemd's user units" });
      commands.push({ argv: ["systemctl", "--user", "enable", "--now", unit], description: "enable and start the unit" });
      return commands;
    }
    if (action === "uninstall") {
      return [{ argv: ["systemctl", "--user", "disable", "--now", unit], description: "disable and stop the unit", optional: true }];
    }
    return [{ argv: ["systemctl", "--user", "is-active", unit], description: "ask systemd for the unit state" }];
  }

  if (platform === "macos") {
    const target = `gui/${currentUid()}/${SERVICE_LABEL}`;
    if (action === "install") {
      return [
        { argv: ["launchctl", "bootout", target], description: "stop any loaded copy", optional: true },
        { argv: ["launchctl", "bootstrap", `gui/${currentUid()}`, config.path], description: "load the LaunchAgent" },
      ];
    }
    if (action === "uninstall") {
      return [{ argv: ["launchctl", "bootout", target], description: "stop and unload the LaunchAgent", optional: true }];
    }
    return [{ argv: ["launchctl", "print", target], description: "ask launchd for the job state" }];
  }

  if (action === "install") {
    return [
      { argv: ["schtasks", "/End", "/TN", SERVICE_TASK], description: "stop a running copy", optional: true },
      { argv: ["schtasks", "/Create", "/TN", SERVICE_TASK, "/XML", config.path, "/F"], description: "create or replace the scheduled task" },
      { argv: ["schtasks", "/Run", "/TN", SERVICE_TASK], description: "start the scheduled task" },
    ];
  }
  if (action === "uninstall") {
    return [
      { argv: ["schtasks", "/End", "/TN", SERVICE_TASK], description: "stop the scheduled task", optional: true },
      { argv: ["schtasks", "/Delete", "/TN", SERVICE_TASK, "/F"], description: "delete the scheduled task", optional: true },
    ];
  }
  return [{ argv: ["schtasks", "/Query", "/TN", SERVICE_TASK, "/FO", "LIST"], description: "ask Task Scheduler for the task state" }];
}

/** The real runner. Tests replace it; the CLI uses this one only after explicit confirmation. */
export async function runServiceCommand(argv: string[]): Promise<ServiceRunResult> {
  try {
    const proc = Bun.spawn(argv, { stdout: "pipe", stderr: "pipe", env: process.env });
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { code: typeof code === "number" ? code : 1, stdout, stderr };
  } catch (err) {
    return { code: 127, stdout: "", stderr: (err as Error).message || String(err) };
  }
}

export async function runServiceCommands(commands: ServiceCommand[], runner: ServiceRunner = runServiceCommand): Promise<{ results: ServiceCommandResult[]; ok: boolean }> {
  const results: ServiceCommandResult[] = [];
  let ok = true;
  for (const command of commands) {
    let result: ServiceRunResult;
    try {
      result = await runner(command.argv);
    } catch (err) {
      result = { code: 127, stdout: "", stderr: (err as Error).message || String(err) };
    }
    results.push({ command, code: result.code, stderr: redactSecrets(result.stderr) });
    if (result.code !== 0 && !command.optional) {
      ok = false;
      break;
    }
  }
  return { results, ok };
}

function inside(base: string, target: string): boolean {
  const rel = relative(resolve(base), resolve(target));
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function looksGenerated(platform: ServicePlatform, content: string): boolean {
  if (platform === "linux") return content.includes("[Unit]") && content.includes("Description=VicBot") && content.includes("[Service]") && content.includes("ExecStart=");
  if (platform === "macos") return content.includes("<key>Label</key>") && content.includes(SERVICE_LABEL) && content.includes("<plist");
  return content.includes("<Task") && content.includes(SERVICE_TASK) && content.includes("<Actions");
}

/** Manager wording for a service it does not know about, not a permission or transport failure. */
function serviceAbsent(result: ServiceCommandResult): boolean {
  if (result.code === 127) return false;
  return /not (?:found|loaded|running|installed)|does not exist|could not find|cannot find|no such|unknown task/i.test(result.stderr);
}

/**
 * A service action may overwrite or delete only a file that is itself a generated VicBot
 * definition, and never a path inside the data directory. A mistyped --out must not be able to
 * delete the database or an unrelated file.
 */
function assertDefinitionPath(platform: ServicePlatform, config: ServiceConfig, action: "install" | "uninstall"): void {
  const target = resolve(config.path);
  if (inside(config.home, target)) {
    throw new Error(`refusing to ${action} ${target}: it is inside the VicBot data directory (${config.home}); choose a service path outside it`);
  }
  if (!existsSync(target)) return;
  const info = lstatSync(target);
  if (info.isSymbolicLink()) throw new Error(`refusing to ${action} ${target}: it is a symbolic link, not a generated definition`);
  if (!info.isFile()) throw new Error(`refusing to ${action} ${target}: it is not a regular file`);
  if (!looksGenerated(platform, readFileSync(target, "utf8"))) {
    throw new Error(`refusing to ${action} ${target}: it does not look like a VicBot service definition; remove it yourself if it is stale`);
  }
}

/**
 * Write the generated definition, then register it with the host's manager. The file is written
 * before the manager runs so a failure still leaves an inspectable definition; a retry is safe.
 */
export async function installService(platform: ServicePlatform, opts: ServiceOptions = {}, runner: ServiceRunner = runServiceCommand): Promise<ServiceActionResult> {
  const config = serviceConfig(platform, opts);
  assertDefinitionPath(platform, config, "install");
  const home = opts.home ?? HOME;
  if (platform !== "linux") mkdirSync(join(home, "logs"), { recursive: true, mode: 0o700 });
  mkdirSync(dirname(config.path), { recursive: true });
  writeFileSync(config.path, config.content, { mode: 0o600 });
  try {
    chmodSync(config.path, 0o600);
  } catch {}
  const { results, ok } = await runServiceCommands(serviceCommands(platform, config, "install"), runner);
  return { config, results, ok };
}

/**
 * Unregister through the platform manager, then remove only the generated definition. It never
 * deletes the data directory. If the manager cannot confirm the service stopped or is absent, the
 * definition is retained for a retry rather than deleted.
 */
export async function uninstallService(platform: ServicePlatform, opts: ServiceOptions = {}, runner: ServiceRunner = runServiceCommand): Promise<ServiceActionResult> {
  const config = serviceConfig(platform, opts);
  assertDefinitionPath(platform, config, "uninstall");
  const { results } = await runServiceCommands(serviceCommands(platform, config, "uninstall"), runner);
  const failed = results.filter((result) => result.code !== 0);
  const managerMissing = failed.some((result) => result.code === 127);
  // A manager that says the unit/task is absent is a safe, idempotent uninstall. Any other failure
  // (permission, manager unavailable, ambiguous error) keeps the definition so it can be retried
  // and so a registered service never silently points at a deleted file.
  const confirmedAbsent = failed.length > 0 && !managerMissing && failed.every(serviceAbsent);
  const canRemove = failed.length === 0 || confirmedAbsent;
  let removed = false;
  if (canRemove && existsSync(config.path)) {
    assertDefinitionPath(platform, config, "uninstall");
    rmSync(config.path, { force: true });
    removed = true;
  }
  const retained = !canRemove && existsSync(config.path);
  return { config, results, ok: canRemove, removed, retained };
}

function parseServiceState(platform: ServicePlatform, result: ServiceRunResult, fileExists: boolean): ServiceState {
  const out = result.stdout;
  if (platform === "linux") {
    const value = out.trim().toLowerCase();
    if (value === "active") return "running";
    if (value === "inactive" || value === "failed" || value === "deactivating" || value === "activating") return "stopped";
    return fileExists ? "installed" : "unknown";
  }
  if (platform === "macos") {
    if (result.code === 0) {
      if (/state\s*=\s*running/i.test(out)) return "running";
      if (/state\s*=\s*not running/i.test(out)) return "stopped";
      return fileExists ? "installed" : "unknown";
    }
    return fileExists ? "installed" : "unknown";
  }
  if (result.code === 0) {
    if (/Status:\s*Running/i.test(out)) return "running";
    if (/Status:\s*(Ready|Disabled|Stopped)/i.test(out)) return "stopped";
    return fileExists ? "installed" : "unknown";
  }
  return fileExists ? "installed" : "unknown";
}

/** Read-only: it never writes the definition, creates a directory or changes the manager state. */
export async function statusService(platform: ServicePlatform, opts: ServiceOptions = {}, runner: ServiceRunner = runServiceCommand): Promise<ServiceStatusResult> {
  const config = serviceConfig(platform, opts);
  const command = serviceCommands(platform, config, "status")[0]!;
  let result: ServiceRunResult;
  try {
    result = await runner(command.argv);
  } catch (err) {
    result = { code: 127, stdout: "", stderr: (err as Error).message || String(err) };
  }
  const managerMissing = result.code === 127;
  return {
    platform,
    path: config.path,
    home: config.home,
    state: managerMissing ? "unknown" : parseServiceState(platform, result, existsSync(config.path)),
    managerMissing,
  };
}

/** Refuse to point a host's service manager at another platform's commands by accident. */
export function platformMismatch(platform: ServicePlatform, override = false): string | null {
  if (override || platform === currentPlatform()) return null;
  return `refusing to manage a ${platform} service from this ${currentPlatform()} host; pass --force-platform only when that platform's manager is actually available`;
}
