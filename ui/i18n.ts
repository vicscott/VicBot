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
  status: { zh: "系统状态", en: "Status" },
  academicReadingInstitution: { zh: "通过机构访问", en: "Use institutional access" },
  academicReadingConfirmed: { zh: "我已登录，继续", en: "I've signed in — continue" },
  academicReadingCancelLogin: { zh: "取消登录", en: "Cancel sign-in" },
  academicReadingLoginLabel: { zh: "机构登录", en: "Institutional sign-in" },
  academicReadingLoginHint: {
    zh: "请在已配对的网页中确认已完成机构登录。如果 Ego-Lite 提示交还控制权，请在浏览器中确认。聊天里回复数字不会完成这次确认，来自微信的任务也一样。",
    en: "Confirm in the paired web app, then return control in Ego-Lite if prompted. A numbered reply in chat cannot complete this confirmation, including for tasks started in WeChat.",
  },
  academicReadingInstitutionHint: {
    zh: "机构登录会在 VicBot 主机的 Ego-Lite 浏览器中打开，同一浏览器配置下的任务共享登录状态。不要在聊天中发送账号、密码或验证码。",
    en: "Sign in through Ego-Lite on the VicBot host. Tasks on the same browser profile share sign-ins. Never send an account, password or verification code in chat.",
  },
  copy: { zh: "复制", en: "Copy" },
  copied: { zh: "已复制", en: "Copied" },
  updateInstallAndroid: { zh: "安装更新", en: "Install update" },
  updateInstallNoChecksumOffer: { zh: "这个版本没有发布校验和，不能一键安装；请用下载链接。", en: "This release publishes no checksum, so it cannot be installed in one click; use the download link." },
  updateInstallNoAsset: { zh: "这个平台没有可自动安装的包，请用下载链接。", en: "Nothing published matches this host; use the download link." },
  conclusion: { zh: "核心结论", en: "Conclusion" },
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
