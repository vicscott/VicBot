import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  app,
  BrowserWindow,
  clipboard,
  ipcMain,
  Menu,
  nativeImage,
  nativeTheme,
  shell,
  Tray,
} from "electron";
import { CoreManager } from "./core-manager.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const APP_ROOT = resolve(__dirname, "..");
const SPLASH_PATH = join(__dirname, "splash.html");

const STATE_FILE = () => join(app.getPath("userData"), "window-state.json");

let mainWindow = null;
let tray = null;
let isQuitting = false;
let stopCoreOnQuit = false;
let homeOrigin = "http://127.0.0.1:7420";
const allowedAppOrigins = new Set(["http://127.0.0.1:7420", "https://vicbot.dpdns.org"]);

const core = new CoreManager({
  appRoot: APP_ROOT,
  resourcesPath: process.resourcesPath,
  isPackaged: app.isPackaged,
});

function loadWindowBounds() {
  try {
    const saved = JSON.parse(readFileSync(STATE_FILE(), "utf8"));
    if (
      saved &&
      Number.isFinite(saved.width) &&
      Number.isFinite(saved.height) &&
      saved.width >= 760 &&
      saved.height >= 540
    ) {
      return saved;
    }
  } catch {}
  return { width: 1320, height: 840 };
}

function saveWindowBounds(win) {
  if (!win || win.isDestroyed() || win.isMinimized()) return;
  try {
    const bounds = win.getBounds();
    mkdirSync(app.getPath("userData"), { recursive: true });
    writeFileSync(STATE_FILE(), JSON.stringify(bounds, null, 2));
  } catch {}
}

function resolveIconPath() {
  const candidates = [
    join(APP_ROOT, "resources", "icon.png"),
    resolve(APP_ROOT, "..", "ui", "icons", "icon-192.png"),
  ];
  return candidates.find((p) => existsSync(p)) || null;
}

function isVicBotAppUrl(raw) {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol === "file:" && parsed.pathname === SPLASH_PATH) return true;
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    if (allowedAppOrigins.has(parsed.origin)) return true;
    if (parsed.origin === homeOrigin) return true;
    // Allow local/LAN VicBot origins or explicit workspace navigation triggered inside the app.
    const host = parsed.hostname;
    if (host === "127.0.0.1" || host === "localhost" || host === "::1") return true;
    if (/^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/.test(host)) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

function createWindow(targetUrl, isPrimary = false) {
  const bounds = isPrimary ? loadWindowBounds() : { width: 1200, height: 780 };
  const isMac = process.platform === "darwin";
  const iconPath = resolveIconPath();
  const win = new BrowserWindow({
    ...bounds,
    minWidth: 760,
    minHeight: 540,
    show: false,
    title: "VicBot",
    backgroundColor: nativeTheme.shouldUseDarkColors ? "#000000" : "#f5f6f8",
    ...(iconPath && !isMac ? { icon: iconPath } : {}),
    ...(isMac
      ? {
          titleBarStyle: "hiddenInset",
          trafficLightPosition: { x: 16, y: 16 },
        }
      : {}),
    webPreferences: {
      preload: join(__dirname, "preload.mjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  win.once("ready-to-show", () => {
    if (!win.isDestroyed()) win.show();
  });

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (isVicBotAppUrl(url)) {
      allowedAppOrigins.add(new URL(url).origin);
      createWindow(url, false);
      return { action: "deny" };
    }
    if (/^https?:\/\//i.test(url)) void shell.openExternal(url);
    return { action: "deny" };
  });

  win.webContents.on("will-navigate", (event, url) => {
    if (isVicBotAppUrl(url)) {
      try {
        allowedAppOrigins.add(new URL(url).origin);
      } catch {}
      return;
    }
    event.preventDefault();
    if (/^https?:\/\//i.test(url)) void shell.openExternal(url);
  });

  if (isPrimary) {
    win.on("resize", () => saveWindowBounds(win));
    win.on("move", () => saveWindowBounds(win));
    win.on("close", (event) => {
      saveWindowBounds(win);
      if (!isQuitting && tray) {
        event.preventDefault();
        win.hide();
      }
    });
    win.on("closed", () => {
      if (mainWindow === win) mainWindow = null;
    });
  }

  if (targetUrl) {
    void win.loadURL(targetUrl);
  } else {
    void win.loadFile(SPLASH_PATH);
  }
  return win;
}

function showMainWindow(hashRoute) {
  if (!mainWindow || mainWindow.isDestroyed()) {
    mainWindow = createWindow(hashRoute ? `${homeOrigin}/${hashRoute}` : homeOrigin, true);
  } else {
    if (hashRoute) {
      void mainWindow.loadURL(`${homeOrigin}/${hashRoute}`);
    }
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  }
}

function buildAppMenu() {
  const isMac = process.platform === "darwin";
  const template = [
    ...(isMac
      ? [
          {
            label: app.name,
            submenu: [
              { role: "about" },
              { type: "separator" },
              { label: "设置…", accelerator: "CmdOrCtrl+,", click: () => showMainWindow("#/settings/general") },
              { type: "separator" },
              { role: "hide" },
              { role: "hideOthers" },
              { role: "unhide" },
              { type: "separator" },
              {
                label: "退出 VicBot 客户端",
                accelerator: "CmdOrCtrl+Q",
                click: () => {
                  isQuitting = true;
                  app.quit();
                },
              },
            ],
          },
        ]
      : []),
    {
      label: "编辑",
      submenu: [
        { role: "undo" },
        { role: "redo" },
        { type: "separator" },
        { role: "cut" },
        { role: "copy" },
        { role: "paste" },
        { role: "selectAll" },
      ],
    },
    {
      label: "工作区",
      submenu: [
        {
          label: "返回本机工作区",
          accelerator: "CmdOrCtrl+Shift+H",
          click: () => showMainWindow("#/talk"),
        },
        {
          label: "手机扫码连接与网络设置",
          click: () => showMainWindow("#/settings/devices"),
        },
        {
          label: "模型与内置 Pi SDK 设置",
          click: () => showMainWindow("#/settings/engines"),
        },
        { type: "separator" },
        {
          label: "在系统浏览器中打开",
          click: () => void shell.openExternal(homeOrigin),
        },
        {
          label: "复制本机访问地址",
          click: () => clipboard.writeText(homeOrigin),
        },
        { type: "separator" },
        {
          label: "重启本地 VicBot 引擎",
          click: () => void bootCoreAndLoad(true),
        },
      ],
    },
    {
      label: "视图",
      submenu: [
        { role: "reload" },
        { role: "forceReload" },
        { role: "toggleDevTools" },
        { type: "separator" },
        { role: "resetZoom" },
        { role: "zoomIn" },
        { role: "zoomOut" },
        { type: "separator" },
        { role: "togglefullscreen" },
      ],
    },
    {
      label: "窗口",
      submenu: [
        { role: "minimize" },
        { role: "close" },
        ...(isMac ? [{ type: "separator" }, { role: "front" }] : []),
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function updateTrayMenu() {
  if (!tray) return;
  const st = core.getStatus();
  const statusLabel =
    st.state === "running"
      ? `VicBot 运行中 · ${st.url}`
      : st.state === "starting"
        ? "VicBot 启动中…"
        : "VicBot 未运行";
  const menu = Menu.buildFromTemplate([
    { label: statusLabel, enabled: false },
    { type: "separator" },
    { label: "打开 VicBot", click: () => showMainWindow() },
    { label: "返回本机工作区", click: () => showMainWindow("#/talk") },
    { label: "手机扫码连接 / 网络设置", click: () => showMainWindow("#/settings/devices") },
    { label: "复制本机局域网地址", click: () => clipboard.writeText(homeOrigin) },
    { label: "在浏览器中打开", click: () => void shell.openExternal(homeOrigin) },
    { type: "separator" },
    { label: "重启本地引擎", click: () => void bootCoreAndLoad(true) },
    { type: "separator" },
    {
      label: "仅退出桌面客户端（后台保持服务）",
      click: () => {
        stopCoreOnQuit = false;
        isQuitting = true;
        app.quit();
      },
    },
    {
      label: "退出并停止本地服务",
      click: () => {
        stopCoreOnQuit = true;
        isQuitting = true;
        app.quit();
      },
    },
  ]);
  tray.setContextMenu(menu);
  tray.setToolTip(`VicBot (${st.url})`);
}

function initTray() {
  const iconPath = resolveIconPath();
  if (!iconPath) return;
  let icon = nativeImage.createFromPath(iconPath);
  if (process.platform === "darwin") {
    icon = icon.resize({ width: 18, height: 18 });
  } else {
    icon = icon.resize({ width: 20, height: 20 });
  }
  tray = new Tray(icon);
  tray.on("click", () => showMainWindow());
  updateTrayMenu();
}

async function bootCoreAndLoad(restart = false) {
  try {
    if (mainWindow && !mainWindow.isDestroyed()) {
      await mainWindow.loadFile(SPLASH_PATH);
    }
    const status = restart ? await core.restart() : await core.ensureStarted();
    homeOrigin = new URL(status.url).origin;
    allowedAppOrigins.add(homeOrigin);
    allowedAppOrigins.add(new URL(status.loopbackUrl).origin);
    updateTrayMenu();
    if (mainWindow && !mainWindow.isDestroyed()) {
      await mainWindow.loadURL(status.url);
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    updateTrayMenu();
    if (mainWindow && !mainWindow.isDestroyed()) {
      await mainWindow.loadFile(SPLASH_PATH, { query: { error: message } });
    }
  }
}

function registerIpc() {
  ipcMain.handle("vicbot:core-status", () => core.getStatus());
  ipcMain.handle("vicbot:return-home", () => {
    showMainWindow("#/talk");
    return homeOrigin;
  });
  ipcMain.handle("vicbot:open-in-browser", (_event, url) => {
    const target = typeof url === "string" && /^https?:\/\//i.test(url) ? url : homeOrigin;
    return shell.openExternal(target);
  });
  ipcMain.handle("vicbot:open-external", (_event, url) => {
    if (typeof url === "string" && /^https?:\/\//i.test(url)) {
      return shell.openExternal(url);
    }
  });
  ipcMain.handle("vicbot:open-workspace-window", (_event, url) => {
    if (typeof url !== "string" || !/^https?:\/\//i.test(url)) return;
    try {
      allowedAppOrigins.add(new URL(url).origin);
    } catch {
      return;
    }
    createWindow(url, false);
  });
  ipcMain.handle("vicbot:restart-core", () => bootCoreAndLoad(true));
  ipcMain.on("vicbot:theme", (_event, dark) => {
    const color = dark ? "#000000" : "#f5f6f8";
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) win.setBackgroundColor(color);
    }
  });
}

const singleLock = app.requestSingleInstanceLock();
if (!singleLock) {
  app.quit();
} else {
  app.on("second-instance", () => showMainWindow());

  app.whenReady().then(async () => {
    registerIpc();
    buildAppMenu();
    initTray();
    mainWindow = createWindow(null, true);
    await bootCoreAndLoad(false);

    app.on("activate", () => showMainWindow());
  });

  app.on("before-quit", (event) => {
    isQuitting = true;
    if (stopCoreOnQuit) {
      event.preventDefault();
      stopCoreOnQuit = false;
      void core.stopAny().finally(() => app.exit(0));
    }
  });

  app.on("window-all-closed", () => {
    if (process.platform !== "darwin" && !tray) {
      isQuitting = true;
      app.quit();
    }
  });
}
