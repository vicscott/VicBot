import "./updates.css";
import type { BusMessage, UpdateHostView, UpdateInstallState } from "../../../src/types";
import { ANDROID_UPDATE_INTERVAL_MS, checkStandaloneAndroidRelease } from "../../android-updates";
import { clientPlatform, clientReleaseAsset, hostClientPlatform, hostDownloadAsset, hostInstallAsset, releaseNoteLines } from "../../update-asset";
import { androidInstallOffer, cancelAndroidInstall, isNativeInstall, nativeAppVersion, resolveAndroidInstallPlan, startAndroidInstall } from "../../update-install";
import { api } from "../../core/connection";
import { button, h, patch, toast, tr, type Entry, type Kid } from "../../core/dom";
import type { Section, Service } from "../../core/feature";
import { action, line, lines, outside } from "../../core/kit";
import { changed, data, onMessage, subscribe } from "../../core/store";

type Status = Omit<Extract<BusMessage, { type: "update" }>["status"], "branch" | "upstream">;
interface Reply {
  status?: Status | null;
  host?: UpdateHostView;
  install?: UpdateInstallState | null;
}

const DISMISSED = "vicbot.update.dismissed";
const ACTIVE: string[] = ["checking", "downloading", "verifying", "self-test", "installing", "restarting"];

let status: Status | null = null;
let host: UpdateHostView | null = null;
let install: UpdateInstallState | null = null;
/** Somebody asked by hand, so an earlier "later" does not hide the answer. */
let asked = false;
let poll: ReturnType<typeof setTimeout> | undefined;

const bare = (version: string | null | undefined) => (version ?? "").trim().replace(/^v/i, "");
const running = () => !!install && ACTIVE.includes(install.phase);

function take(view: Reply): void {
  const before = install;
  if (view.status !== undefined) status = view.status;
  host = view.host ?? host;
  // What the phone installs is its own attempt. The host's state must not replace its progress.
  if (view.install !== undefined && !isNativeInstall(install)) install = view.install;
  if (install?.phase === "cancelled") install = null;
  if (before && install?.phase === "done" && before.phase !== "done") toast(tr(`已更新到 ${install.version}。`, `Updated to ${install.version}.`));
  clearTimeout(poll);
  // A restart takes the stream away, so progress is asked for as well, though not forever.
  if (running() && !isNativeInstall(install) && Date.now() - install!.startedAt < 15 * 60_000) poll = setTimeout(() => void refresh().catch(() => take({})), 800);
  changed();
}

async function refresh(): Promise<void> {
  // A device that only answers questions cannot read this.
  if (data.meta && data.meta.you.scope !== "notify") take(await api<Reply>("/v1/update"));
}

/** What is on offer. After a restart the host can still announce the version it has just become. */
function offer(): Status | null {
  if (!status?.latest || !status.behind) return null;
  const phone = androidInstallOffer(status);
  if (!phone && bare(status.latest) === bare(data.meta?.version)) return null;
  // Installed, or handed to the system's own installer: there is nothing left to press.
  if (install && ["done", "staged"].includes(install.phase) && bare(install.version) === bare(status.latest)) return phone || install.phase === "staged" ? status : null;
  return status;
}

function progress(at: UpdateInstallState): string {
  const mb = (bytes: number) => (bytes / 1048576).toFixed(1);
  switch (at.phase) {
    case "checking":
      return tr("正在确认版本…", "Checking the release…");
    case "downloading":
      return at.total
        ? tr(`正在下载 ${Math.round((at.bytes / at.total) * 100)}% · ${mb(at.bytes)} / ${mb(at.total)} MB`, `Downloading ${Math.round((at.bytes / at.total) * 100)}% · ${mb(at.bytes)} / ${mb(at.total)} MB`)
        : tr(`正在下载 ${mb(at.bytes)} MB`, `Downloading ${mb(at.bytes)} MB`);
    case "verifying":
      return at.verified === "none" ? tr("这个版本没有发布校验和，安装时无法校验（已按你的选择继续）。", "This release publishes no checksum, so the download cannot be verified (continuing because you asked).") : tr("正在校验发布方给的 SHA-256…", "Verifying the published SHA-256…");
    case "self-test":
      return tr("正在确认下载的程序能跑起来…", "Checking that the download runs…");
    case "installing":
      return at.kind === "installer" ? tr("正在打开安装程序…", "Opening the installer…") : tr("正在替换当前程序…", "Replacing the current program…");
    case "staged":
      return tr(`${at.asset ?? at.version} 已打开，接下来交给系统安装程序。`, `${at.asset ?? at.version} is open; the system installer takes over from here.`);
    case "restarting":
      return tr(`已安装 ${at.version}，正在重启…`, `Installed ${at.version}; restarting…`);
    case "done":
      return tr(`已安装 ${at.version}，重启 VicBot 后生效。`, `Installed ${at.version}; restart VicBot to run it.`);
    case "failed":
      return tr(`安装没有完成：${at.problem ?? ""}`, `The install did not finish: ${at.problem ?? ""}`);
    default:
      return "";
  }
}

/** The one press that fits this machine, or why there is none. */
function install_(now: Status): HTMLElement | string {
  const phone = androidInstallOffer(now);
  if (phone)
    return phone.show
      ? action("primary small", tr("安装更新", "Install the update"), async () => {
          const plan = await resolveAndroidInstallPlan(now);
          if (!plan) return toast(tr("已是最新版本。", "Already up to date."));
          await startAndroidInstall(plan, (state) => {
            install = state;
            take({});
          });
        })
      : (phone.reason ?? "");
  const full = data.meta?.you.scope === "full";
  if (now.channel !== "release")
    return full && !now.dirty && !now.ahead
      ? action("primary small", tr("更新并重启", "Update and restart"), async () => {
          const { message } = await api<{ message: string }>("/v1/update/apply", { body: {} });
          toast(message);
        })
      : "";
  if (!full) return tr("安装需要完整权限的设备。", "Installing needs a device with full access.");
  if (!host) return tr("主机上的 VicBot 较旧，只能下载安装包手动升级。", "The host runs an older VicBot. Download the installer instead.");
  if (host.problem) return host.problem;
  if (host.kind === "none" || !hostInstallAsset(now.assets ?? [], host)) return tr("这个平台没有可自动安装的包，请用下载链接。", "Nothing published matches this host; use the download link.");
  return action("primary small", host.kind === "binary" ? tr("安装并重启", "Install and restart") : tr("下载并打开安装程序", "Download and open the installer"), async () => take(await api<Reply>("/v1/update/install", { body: { action: "start" } })));
}

function card(now: Status, close: boolean): HTMLElement {
  const release = now.channel === "release";
  const title = release ? tr(`有新版本 ${now.latest}（现在是 ${now.current ?? ""}）`, `Version ${now.latest} is available (now ${now.current ?? ""})`) : tr(`有 ${now.behind} 个新更新（${now.current} 到 ${now.latest}）`, `${now.behind} new ${now.behind === 1 ? "update" : "updates"} (${now.current} to ${now.latest})`);
  const notes = release ? releaseNoteLines(now.releaseNotes, { version: now.latest!, limit: 4 }) : now.commits.slice(0, 5);
  const busy = running();
  const share = install?.phase === "downloading" && install.total ? install.bytes / install.total : null;
  const bar = h("progress");
  if (share !== null) bar.value = share;
  // The page may be open on the host itself, which knows its exact processor. Any other device gets its own kind of file.
  const own = data.meta?.you.device === "local" && hostClientPlatform(host?.platform ?? "") === clientPlatform() ? hostDownloadAsset(now.assets ?? [], host) : null;
  const url = own?.url ?? clientReleaseAsset(now.assets ?? [])?.url ?? now.releaseUrl ?? now.assetUrl;
  const press = busy ? "" : install_(now);
  const stop = async () => (isNativeInstall(install) ? cancelAndroidInstall() : take(await api<Reply>("/v1/update/install", { body: { action: "cancel" } })));
  const later = () => {
    localStorage.setItem(DISMISSED, now.latest!);
    asked = false;
    changed();
  };
  const kids: Kid[] = busy ? [install!.phase !== "restarting" && action("small", tr("取消", "Cancel"), stop)] : [press instanceof Node && press, url && outside(url, tr("下载新版本", "Download it")), close && button("small", tr("稍后", "Later"), later)];
  return h(
    "div",
    "update",
    h("strong", "", title),
    !install && notes.length > 0 && h("ul", "", ...notes.map((note) => h("li", "", note))),
    install && h("span", install.phase === "failed" ? "form-error" : "", progress(install)),
    busy && bar,
    typeof press === "string" && press !== "" && h("span", "hint", press),
    h("div", "tools", ...kids),
  );
}

function entries(close: boolean): Entry[] {
  const now = offer();
  if (!now || (close && !asked && !install && localStorage.getItem(DISMISSED) === now.latest)) return [];
  const at = install && [install.phase, install.bytes, install.problem];
  return [{ key: "update", sig: JSON.stringify([now.latest, now.behind, at, host, tr("zh", "en")]), make: () => card(now, close) }];
}

export const updates: Service = {
  start() {
    onMessage((message) => {
      if (message === null) void refresh().catch(() => {});
      else if (message.type === "update") take({ status: message.status });
      else if (message.type === "update-install") take({ install: message.install });
    });
    // A phone without a host can be out of date all the same, so it reads the public release page itself.
    const alone = async () => {
      const version = nativeAppVersion();
      const platform = (window as Window & { Capacitor?: { getPlatform?(): string } }).Capacitor?.getPlatform?.();
      if (data.meta || document.hidden || !version || platform !== "android") return;
      const found = await checkStandaloneAndroidRelease({ currentVersion: version });
      if (!found.problem) take({ status: found });
    };
    void alone();
    setInterval(() => void alone(), ANDROID_UPDATE_INTERVAL_MS);
  },
  notices: () => entries(true),
};

export const update: Section = {
  id: "update",
  group: "host",
  title: () => tr("更新", "Updates"),
  when: (meta) => meta.you.scope !== "notify",
  mount(place) {
    const note = h("span", "hint");
    note.role = "status";
    const check = action("small", tr("检查更新", "Check for updates"), async () => {
      note.textContent = tr("正在检查更新…", "Checking for updates…");
      try {
        const { status: found } = await api<{ status: Status }>("/v1/update/check", { body: {} });
        asked = true;
        // The answer describes the release. What this host can do with it is asked separately.
        take({ ...(await api<Reply>("/v1/update").catch(() => ({}))), status: found });
        note.textContent = found.behind > 0 ? "" : (found.problem ?? tr("已是最新版本。", "Already up to date."));
      } catch (err) {
        note.textContent = "";
        throw err;
      }
    });
    const slot = h("div");
    place.append(lines(line("VicBot", data.meta?.version ?? "", note, check)), slot);
    const draw = () => patch(slot, entries(false));
    draw();
    return { destroy: subscribe(draw) };
  },
};
