import jsQR from "jsqr";
import { directAddress, relayPairLink } from "../src/connection";
import { getLang } from "./i18n";

type Mode = "direct" | "relay";

interface AppLinks {
  getLaunchUrl(): Promise<{ url: string } | undefined>;
  addListener(event: "appUrlOpen", handler: (event: { url: string }) => void): unknown;
}

export function initMobileConnect(connected: () => boolean, accept: (base: string, token: string) => void) {
  const el = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
  const dialog = el<HTMLDialogElement>("mobile-connect");
  const title = el("mobile-connect-title");
  const form = dialog.querySelector("form")!;
  const modes = el("mobile-connect-modes");
  const direct = el<HTMLFieldSetElement>("mobile-direct-fields");
  const relay = el<HTMLFieldSetElement>("mobile-relay-fields");
  const ip = el<HTMLInputElement>("mobile-ip");
  const port = el<HTMLInputElement>("mobile-port");
  const username = el<HTMLInputElement>("mobile-user");
  const password = el<HTMLInputElement>("mobile-password");
  const secure = el<HTMLInputElement>("mobile-https");
  const link = el<HTMLInputElement>("mobile-link");
  const file = el<HTMLInputElement>("mobile-qr-file");
  const camera = el<HTMLButtonElement>("mobile-camera");
  const video = el<HTMLVideoElement>("mobile-video");
  const back = el<HTMLButtonElement>("mobile-connect-back");
  const submit = el<HTMLButtonElement>("mobile-connect-submit");
  const status = el("mobile-connect-status");
  const canvas = document.createElement("canvas");
  let mode: Mode | null = null;
  let stream: MediaStream | null = null;
  let frame = 0;
  let scan = 0;
  let busy = false;
  const text = (en: string, zh: string) => getLang() === "zh" ? zh : en;

  function stopScan(): void {
    scan++;
    cancelAnimationFrame(frame);
    for (const track of stream?.getTracks() ?? []) track.stop();
    stream = null;
    video.srcObject = null;
    video.hidden = true;
    camera.textContent = text("Scan QR code", "扫描二维码");
  }

  function render(): void {
    title.textContent = mode === "direct" ? text("Direct connection", "直连主机")
      : mode === "relay" ? text("Connect via Relay", "通过 Relay 连接") : text("Connect to VicBot", "连接 VicBot");
    el("mobile-connect-intro").textContent = mode === "direct"
      ? text("Use the account set up in Devices on your host. Use HTTP only on a trusted network.", "使用主机「设备」中设置的账号。请仅在可信网络内使用 HTTP。")
      : mode === "relay" ? text("Get a pairing link or QR code from Devices on your host.", "在主机的「设备」中生成配对链接或二维码。")
      : text("Choose how this phone will reach your VicBot host.", "选择手机连接 VicBot 主机的方式。");
    for (const [key, heading, hint] of [
      ["direct", text("Direct", "直连"), text("Connect on the same network or via VPN.", "在同一网络或通过 VPN 连接。")],
      ["relay", text("Relay", "Relay 中转"), text("Connect from anywhere with a link or QR code.", "在外网使用链接或二维码连接。")],
    ]) {
      const button = modes.querySelector(`[data-mode=${key}]`)!;
      button.querySelector("strong")!.textContent = heading!;
      button.querySelector("span")!.textContent = hint!;
    }
    el("mobile-ip-label").textContent = text("Host IP address", "主机 IP 地址");
    el("mobile-port-label").textContent = text("Port", "端口");
    el("mobile-user-label").textContent = text("Username", "用户名");
    el("mobile-password-label").textContent = text("Password", "密码");
    el("mobile-https-label").textContent = text("Use HTTPS", "使用 HTTPS");
    el("mobile-link-label").textContent = text("Pairing link", "配对链接");
    el("mobile-image").textContent = text("Choose QR image", "从相册选择");
    back.textContent = mode ? text("Back", "返回") : text("Cancel", "取消");
    submit.textContent = text("Connect", "连接");
    modes.hidden = mode !== null;
    direct.disabled = direct.hidden = mode !== "direct";
    relay.disabled = relay.hidden = mode !== "relay";
    back.hidden = !mode && !connected();
    submit.hidden = !mode;
  }

  function choose(next: Mode | null): void {
    stopScan();
    mode = next;
    status.textContent = "";
    render();
    title.focus();
  }

  function show(): void {
    if (busy) return;
    if (!dialog.open) {
      password.value = "";
      link.value = "";
      choose(null);
      dialog.showModal();
      title.focus();
    }
  }

  function useLink(value: string): void {
    const { base } = relayPairLink(value);
    show();
    choose("relay");
    link.value = value;
    status.textContent = text(`Ready to connect to ${base}`, `即将连接 ${base}`);
    submit.focus();
  }

  function decode(image: CanvasImageSource, width: number, height: number): string | undefined {
    const scale = Math.min(1, 960 / Math.max(width, height));
    canvas.width = Math.round(width * scale);
    canvas.height = Math.round(height * scale);
    const ctx = canvas.getContext("2d", { willReadFrequently: true })!;
    ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
    const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height);
    return jsQR(pixels.data, pixels.width, pixels.height)?.data;
  }

  for (const button of modes.querySelectorAll<HTMLButtonElement>("button")) button.onclick = () => choose(button.dataset.mode as Mode);
  back.onclick = () => mode ? choose(null) : dialog.close();
  dialog.addEventListener("cancel", (event) => {
    if (busy || !connected() || mode) {
      event.preventDefault();
      if (!busy && mode) choose(null);
    }
  });
  dialog.addEventListener("close", stopScan);
  document.addEventListener("visibilitychange", () => { if (document.hidden) stopScan(); });
  el("mobile-image").onclick = () => file.click();
  file.onchange = async () => {
    const selected = file.files?.[0];
    file.value = "";
    if (!selected) return;
    stopScan();
    const attempt = scan;
    const address = URL.createObjectURL(selected);
    try {
      const image = new Image();
      image.src = address;
      await image.decode();
      if (attempt !== scan || busy || !dialog.open) return;
      useLink(decode(image, image.naturalWidth, image.naturalHeight) ?? "");
    } catch {
      if (attempt === scan) status.textContent = text("No VicBot pairing code found in that image.", "未在图片里找到 VicBot 配对二维码。");
    } finally {
      URL.revokeObjectURL(address);
    }
  };
  camera.onclick = async () => {
    if (stream) return stopScan();
    const attempt = ++scan;
    try {
      const started = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: "environment" } }, audio: false });
      if (attempt !== scan || !dialog.open) {
        started.getTracks().forEach((track) => track.stop());
        return;
      }
      stream = started;
      video.srcObject = stream;
      video.hidden = false;
      camera.textContent = text("Stop scan", "停止扫描");
      await video.play();
      let last = 0;
      const readFrame = (now: number) => {
        if (attempt !== scan) return;
        if (now - last >= 200 && video.readyState >= 2 && video.videoWidth && video.videoHeight) {
          last = now;
          const value = decode(video, video.videoWidth, video.videoHeight);
          if (value) {
            try { useLink(value); } catch {
              status.textContent = text("This QR code is not a VicBot pairing link.", "这个二维码不是 VicBot 配对链接。");
            }
            if (attempt !== scan) return;
          }
        }
        frame = requestAnimationFrame(readFrame);
      };
      frame = requestAnimationFrame(readFrame);
    } catch {
      if (attempt !== scan) return;
      stopScan();
      status.textContent = text("Camera unavailable. Choose a QR image or paste a link.", "无法打开摄像头，可以选择二维码图片或粘贴链接。");
    }
  };

  form.onsubmit = async (event) => {
    event.preventDefault();
    if (busy || !mode) return;
    const isRelay = mode === "relay";
    let base: string;
    let request: Record<string, string>;
    try {
      if (isRelay) {
        const parsed = relayPairLink(link.value);
        base = parsed.base;
        request = { code: parsed.code, name: "VicBot Mobile" };
      } else {
        base = directAddress(ip.value, port.value.trim(), secure.checked);
        request = { username: username.value, password: password.value, name: "VicBot Mobile" };
      }
    } catch {
      status.textContent = isRelay ? text("Paste a valid Relay pairing link.", "请粘贴有效的 Relay 配对链接。")
        : text("Check the IP and port (1–65535).", "请检查 IP 地址和端口（1–65535）。");
      return;
    }
    stopScan();
    busy = submit.disabled = back.disabled = true;
    direct.disabled = relay.disabled = true;
    status.textContent = text(`Connecting to ${base}…`, `正在连接 ${base}…`);
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 12_000);
    try {
      const response = await fetch(`${base}/v1/devices/${isRelay ? "pair" : "login"}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(request),
        redirect: "error",
        signal: controller.signal,
      });
      const result = await response.json().catch(() => null) as { token?: string; error?: string } | null;
      if (response.ok && result?.token?.startsWith("vb_")) accept(base, result.token);
      else if (response.status === 404) status.textContent = text("This host does not support this connection method. Check its address and version.", "主机不支持此连接方式，请检查地址和主机版本。");
      else if (response.status === 502 || response.status === 503) status.textContent = text("VicBot host is offline. Check that the host and Relay are running.", "主机暂时离线，请检查 VicBot 和 Relay 是否在运行。");
      else if (result?.error?.startsWith("Too many") || result?.error?.startsWith("too many")) status.textContent = text("Too many attempts. Try again later.", "尝试次数过多，请稍后再试。");
      else if (result?.error?.startsWith("Set up Direct Connect")) status.textContent = text("Set up a direct connection account in Devices on the host.", "请先在主机的「设备」中设置直连账号。");
      else status.textContent = isRelay ? text("Pairing failed. Generate a fresh pairing link.", "配对失败，请在主机生成新的配对链接。")
        : text("Login failed. Check the username and password.", "登录失败，请检查用户名和密码。");
    } catch {
      status.textContent = text("Connection timed out or the host was unreachable. Check the address and network.", "连接超时或主机不可达，请检查地址及网络。");
    } finally {
      clearTimeout(timeout);
      busy = submit.disabled = back.disabled = false;
      direct.disabled = mode !== "direct";
      relay.disabled = mode !== "relay";
    }
  };

  const app = (window as Window & { Capacitor?: { Plugins?: { App?: AppLinks } } }).Capacitor?.Plugins?.App;
  const receive = ({ url }: { url: string }) => {
    if (busy) return;
    try {
      const opened = new URL(url);
      const value = opened.searchParams.get("link");
      if (opened.protocol === "vicbot:" && opened.hostname === "connect" && value) useLink(value);
    } catch {}
  };
  if (app) {
    void Promise.resolve(app.addListener("appUrlOpen", receive)).catch(() => undefined);
    if (!sessionStorage.getItem("vicbot.launchLinkChecked")) {
      sessionStorage.setItem("vicbot.launchLinkChecked", "1");
      void app.getLaunchUrl().then((launch) => { if (launch) receive(launch); }).catch(() => undefined);
    }
  }
  return { show };
}
