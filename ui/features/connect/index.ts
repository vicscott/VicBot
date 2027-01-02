import "./connect.css";
import jsQR from "jsqr";
import { connectionBase, directAddress, pairLink } from "../../../src/connection";
import { buildCloudAuthUrl, capacitorBrowser, injectedCloudOrigin, openCloudAuth, rememberCloudOrigin, savedCloudOrigin, workspaceIdentity, type CloudAction } from "../../cloud";
import { base, changeConnection, hosted, isNative, pair, token } from "../../core/connection";
import { button, h, icon, iconButton, patch, svg, toast, tr } from "../../core/dom";
import type { Section, Service } from "../../core/feature";
import { action, choice, confirmed, dialog, form, line, lines } from "../../core/kit";
import { savedChoices } from './workspaces';
import { data, subscribe } from "../../core/store";
import { isDark, setBrightness } from "../../core/theme";
import { getLang, setLang } from "../../i18n";
import { updates } from "../updates/index";

/** The name this device gets in the host's own list. */
const NAME = isNative ? "VicBot Mobile" : navigator.platform || "browser";

const reach = (url: string, init: RequestInit): Promise<Response> =>
  // A redirect must never carry a code, a password or a token to another address.
  fetch(url, { ...init, redirect: "error", signal: AbortSignal.timeout(12_000) }).catch(() => {
    throw new Error(tr("连接超时或主机不可达，请检查地址和网络。", "The connection timed out or the host could not be reached. Check the address and the network."));
  });

/** Introduces this device to a host and moves there. A refusal names the next step. */
async function join(to: string, how: "pair" | "login", body: object): Promise<void> {
  const res = await reach(`${to}/v1/devices/${how}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...body, name: NAME }) });
  const reply = (await res.json().catch(() => null)) as { token?: string; error?: string } | null;
  if (res.ok && reply?.token?.startsWith("vb_")) return changeConnection(to, reply.token);
  const said = reply?.error ?? "";
  throw new Error(
    res.ok || res.status === 404
      ? tr("这台主机不支持这种连接方式，请检查地址和主机版本。", "This host does not support this way to connect. Check its address and version.")
      : res.status === 502 || res.status === 503
        ? tr("主机暂时离线，请检查 VicBot 和中继是否在运行。", "The host is offline. Check that VicBot and the relay are running.")
        : /^too many/i.test(said)
          ? tr("尝试次数过多，请稍后再试。", "Too many attempts. Try again later.")
          : said.startsWith("Set up Direct Connect")
            ? tr("请先在主机的“设置 → 设备”里设置直连账号。", "First set up a direct connection account under Settings, Devices on the host.")
            : how === "pair"
              ? tr("配对没有成功。配对码只能用一次，请在主机上生成新的。", "Pairing did not work. A code works once, so create a new one on the host.")
              : tr("登录没有成功，请检查用户名和密码。", "Signing in did not work. Check the username and the password."),
  );
}

function readLink(text: string): { base: string; code: string } {
  try {
    return pairLink(text);
  } catch {
    throw new Error(tr("这不是 VicBot 的配对链接。", "This is not a VicBot pairing link."));
  }
}

/** Reads a pairing link through the camera or out of a picture. */
function scanner(found: (text: string) => void, primaryLabel?: string): HTMLElement {
  const video = h("video");
  video.muted = video.playsInline = true;
  const viewfinder = h("div", "scan-frame", video, h("div", "scan-reticle", h("span"), h("span"), h("span"), h("span")));
  viewfinder.hidden = true;
  const canvas = h("canvas");
  let stream: MediaStream | null = null;
  const read = (image: CanvasImageSource, width: number, height: number): string => {
    const scale = Math.min(1, 960 / Math.max(width, height));
    canvas.width = Math.round(width * scale);
    canvas.height = Math.round(height * scale);
    const paper = canvas.getContext("2d", { willReadFrequently: true })!;
    paper.drawImage(image, 0, 0, canvas.width, canvas.height);
    const { data: pixels, width: w, height: hh } = paper.getImageData(0, 0, canvas.width, canvas.height);
    return jsQR(pixels, w, hh)?.data ?? "";
  };
  const scanTitle = primaryLabel ?? tr("扫码连接", "Scan to connect");
  const camera = action("primary scan-cta", scanTitle, () => (stream ? stop() : watch()), "qr");
  const label = () => (camera.querySelector("span")!.textContent = stream ? tr("停止扫描", "Stop scanning") : scanTitle);
  const stop = () => {
    for (const track of stream?.getTracks() ?? []) track.stop();
    stream = video.srcObject = null;
    viewfinder.hidden = true;
    label();
  };
  const watch = async () => {
    try {
      stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: "environment" } }, audio: false });
    } catch {
      throw new Error(tr("打不开摄像头。可以从相册选二维码图片，或者粘贴链接。", "The camera is not available. Choose a picture of the code or paste the link."));
    }
    const mine = stream;
    let refused = "";
    video.srcObject = mine;
    viewfinder.hidden = false;
    label();
    const look = () => {
      if (stream !== mine) return;
      // The window can close, or another app can come to the front, while the camera is still on.
      if (!video.isConnected || document.hidden) return stop();
      const text = video.videoWidth ? read(video, video.videoWidth, video.videoHeight) : "";
      if (text && text !== refused) {
        try {
          found(text);
          return stop();
        } catch (err) {
          refused = text;
          toast((err as Error).message);
        }
      }
      setTimeout(look, 200);
    };
    look();
    await video.play().catch(() => {});
  };
  const picker = Object.assign(h("input"), { type: "file", accept: "image/*", hidden: true });
  picker.onchange = async () => {
    const [file] = picker.files ?? [];
    picker.value = "";
    if (!file) return;
    try {
      const image = await createImageBitmap(file);
      found(read(image, image.width, image.height));
      stop();
    } catch {
      toast(tr("没在这张图片里找到 VicBot 的配对二维码。", "No VicBot pairing code was found in that picture."));
    }
  };
  return h("div", "scanner-box", viewfinder, h("div", "tools scan-actions", camera, button("scan-album", tr("从相册选择", "From photos"), () => picker.click(), "image")), picker);
}

function cloudAuthPanel(compact = false): HTMLElement {
  const fixed = injectedCloudOrigin();
  const initial = fixed ?? savedCloudOrigin() ?? "";
  let editing = !initial;
  const wrap = h("div", "cloud-auth-panel");
  const problem = h("p", "form-error");
  problem.role = "alert";
  const addrInput = h("input", "field");
  addrInput.type = "url";
  addrInput.placeholder = "https://cloud.vicbot.app";
  addrInput.value = initial;
  addrInput.autocomplete = "url" as AutoFill;

  const launch = (how: CloudAction) => {
    problem.textContent = "";
    const raw = fixed ?? addrInput.value;
    const to = fixed ?? rememberCloudOrigin(raw);
    if (!to) {
      editing = true;
      draw();
      addrInput.focus();
      problem.textContent = tr("请先填写 VicBot Cloud 的 HTTPS 地址。", "Enter a valid HTTPS VicBot Cloud address first.");
      return;
    }
    openCloudAuth(buildCloudAuthUrl(to, how, { returnTo: location.href, switching: data.ready }), { native: isNative, browser: capacitorBrowser() });
    toast(tr("在打开的网页里继续登录，这里的工作区不受影响。", "Go on in the page that opened. This workspace stays as it is."));
  };

  const draw = () => {
    const current = fixed ?? savedCloudOrigin();
    const addrField = !fixed && editing
      ? h("label", "cloud-addr-field", h("span", "", tr("Cloud 服务地址", "Cloud server URL")), addrInput)
      : !fixed && current
        ? h(
            "div",
            "cloud-addr-saved",
            h("span", "", current.replace(/^https:\/\//i, "")),
            button("small", tr("更换", "Change"), () => {
              editing = true;
              draw();
              addrInput.focus();
            }),
          )
        : null;
    wrap.replaceChildren(
      ...(addrField ? [addrField] : []),
      problem,
      h(
        "div",
        "cloud-auth-buttons",
        button(compact ? "primary" : "", tr("登录 Cloud", "Sign in"), () => launch("login")),
        button("", tr("注册新账号", "Create account"), () => launch("register")),
      ),
    );
  };
  draw();
  return wrap;
}

const WAYS = {
  link(given: string) {
    const fields = form([{ name: "link", label: tr("配对链接", "Pairing link"), value: given, placeholder: "https://" }], tr("连接", "Connect"), ({ link }) => {
      const { base: to, code } = readLink(link!);
      return join(to, "pair", { code });
    });
    // Reading a code only fills the form. The address stays in sight until somebody presses Connect.
    const take = (text: string) => {
      readLink(text);
      fields.querySelector("input")!.value = text;
    };
    const launch = given && location.pathname === "/relay/" ? button("", tr("在 VicBot App 中打开", "Open in VicBot app"), () => {
      location.href = `vicbot://connect?link=${encodeURIComponent(given)}`;
    }) : null;
    return h("div", "connect-pane", h("p", "hint", tr("在电脑端打开“设置 → 设备与连接”，生成局域网二维码（同一 Wi-Fi）或官方中继二维码（跨网络）。扫码后确认连接。", "Open Settings → Devices and connections on your computer and create a LAN QR code (same Wi-Fi) or Official Relay QR code (cross-network). Scan and confirm to connect.")), scanner(take), fields, launch);
  },
  direct: () =>
    form(
      [
        { name: "ip", label: tr("主机地址", "Host address"), placeholder: "192.168.1.8" },
        { name: "port", label: tr("端口", "Port"), value: "7420" },
        { name: "scheme", label: tr("协议", "Protocol"), hint: tr("HTTP 不加密，只在可信的网络或 VPN 里用。", "HTTP is not encrypted. Use it only on a trusted network or a VPN."), options: [["http", "HTTP"], ["https", "HTTPS"]] },
        { name: "username", label: tr("用户名", "Username"), autocomplete: "username", hint: tr("在主机的“设置 → 设备”里设置的直连账号。", "The direct connection account from Settings, Devices on the host.") },
        { name: "password", label: tr("密码", "Password"), type: "password", autocomplete: "current-password" },
      ],
      tr("连接", "Connect"),
      ({ ip, port, scheme, username, password }) => {
        let to: string;
        try {
          to = directAddress(ip!, port!, scheme === "https");
        } catch {
          throw new Error(tr("请检查主机地址和端口（1–65535）。", "Check the host address and the port (1 to 65535)."));
        }
        return join(to, "login", { username, password });
      },
    ),
  address: () =>
    form(
      [
        { name: "address", label: tr("主机地址", "Host address"), placeholder: "http://192.168.1.8:7420", value: base },
        { name: "code", label: tr("配对码", "Pairing code"), optional: true, autocomplete: "one-time-code", hint: tr("在那台主机上运行 vic pair 得到。", "Run vic pair on that host to get one.") },
      ],
      tr("连接", "Connect"),
      async ({ address, code }) => {
        let to: string;
        try {
          to = connectionBase(address!);
        } catch {
          throw new Error(tr("这个地址不对，应该像 http://192.168.1.8:7420。", "This address is not right. It should look like http://192.168.1.8:7420."));
        }
        if (!to) throw new Error(tr("请填写主机地址。", "Enter the host address."));
        if (code) return join(to, "pair", { code: code.toUpperCase() });
        // Only the host that issued the token may see it.
        const own = to === base ? token() : null;
        const res = await reach(`${to}/v1/meta`, { headers: own ? { authorization: `Bearer ${own}` } : {} });
        if (res.status === 401) throw new Error(tr("这台主机要先配对，请填上配对码。", "This host asks for pairing first. Enter a pairing code."));
        if (!res.ok || !((await res.json().catch(() => null)) as { you?: unknown } | null)?.you) throw new Error(tr("这个地址上没有 VicBot。", "There is no VicBot at this address."));
        await changeConnection(to, own);
      },
    ),
  cloud: () => cloudAuthPanel(true),
};
type Way = keyof typeof WAYS;

function connectForms(given = ""): HTMLElement {
  const ways: [Way, string][] = [
    ["link", tr("扫码连接", "Scan to connect")],
    ["address", tr("配对码", "Pairing code")],
    ["direct", tr("直连账号", "Account")],
    ["cloud", "VicBot Cloud"],
  ];
  const body = h("div");
  const show = (way: Way) => body.replaceChildren(WAYS[way](given));
  show(ways[0]![0]);
  return h("div", "connect-ways", choice<Way>("way", tr("怎么连接", "How to connect"), ways, ways[0]![0], show), body);
}

/** Full-screen native mobile welcome & onboarding experience when no host is paired yet. */
function buildMobileOnboarding(given: string, news: HTMLElement): HTMLElement {
  const mark = svg("svg", { viewBox: "0 0 32 32", class: "onboard-mark", "aria-hidden": "true" });
  mark.append(svg("path", { d: "M7 8 16 24 25 8" }));

  const langBtn = button("small onboard-chip", getLang() === "zh" ? "EN" : "中文", () => {
    setLang(getLang() === "zh" ? "en" : "zh");
    openConnect(given);
  });
  const themeBtn = iconButton(isDark() ? "sun" : "moon", isDark() ? tr("切换浅色", "Light mode") : tr("切换深色", "Dark mode"), () => {
    setBrightness(isDark() ? "light" : "dark");
    themeBtn.replaceChildren(icon(isDark() ? "sun" : "moon"));
  });
  themeBtn.classList.add("onboard-icon-btn");

  const topBar = h(
    "header",
    "onboard-top",
    h("span", "onboard-brand", mark, h("strong", "", "VicBot")),
    h("div", "onboard-top-tools", langBtn, themeBtn),
  );

  const prism = h(
    "div",
    "focus-prism onboard-prism",
    h(
      "div",
      "prism-stack",
      h("span", "prism-plane p1"),
      h("span", "prism-plane p2", h("i", "prism-line l1"), h("i", "prism-line l2")),
      h("span", "prism-plane p3", h("i", "prism-pin")),
    ),
    h("span", "prism-shadow"),
  );
  prism.setAttribute("aria-hidden", "true");

  const hero = h(
    "div",
    "onboard-hero",
    prism,
    h("h1", "", tr("连接你的研究主机", "Connect your research host")),
    h("p", "", tr("扫码配对电脑端 VicBot，跨网络随时继续对话与任务；也可以直接登录 VicBot Cloud。", "Scan your desktop VicBot QR code from any network, or sign in to VicBot Cloud.")),
  );

  // Scanned link confirmation card (hidden until a QR code or incoming link is present)
  const linkForm = form(
    [{ name: "link", label: tr("配对链接", "Pairing link"), value: given, placeholder: "https://" }],
    tr("确认连接主机", "Confirm & connect"),
    ({ link }) => {
      const { base: to, code } = readLink(link!);
      return join(to, "pair", { code });
    },
  );
  const manualDetails = h(
    "details",
    "onboard-more",
    h("summary", "", tr("手动粘贴链接或局域网直连", "Paste link or connect by IP")),
    h(
      "div",
      "onboard-more-body",
      linkForm,
      h("div", "onboard-sub-divider", h("span", "", tr("局域网 / VPN 直连", "Direct LAN / VPN"))),
      WAYS.direct(),
      WAYS.address(),
    ),
  );
  if (given) manualDetails.open = true;

  const take = (text: string) => {
    readLink(text);
    linkForm.querySelector("input")!.value = text;
    manualDetails.open = true;
    toast(tr("已识别配对码，请点击确认连接。", "Pairing code recognized. Tap Confirm & connect."));
    linkForm.scrollIntoView({ behavior: "smooth", block: "nearest" });
  };

  const hostCard = h(
    "section",
    "onboard-card",
    h(
      "div",
      "onboard-card-head",
      h("span", "onboard-badge", icon("qr")),
      h(
        "div",
        "",
        h("h2", "", tr("已有电脑端主机", "Pair your desktop host")),
        h("p", "", tr("在电脑端打开「设置 → 设备与连接」生成局域网或中继二维码", "Open Settings → Devices & connections on your computer")),
      ),
    ),
    scanner(take, tr("扫码配对主机", "Scan QR to pair")),
    manualDetails,
  );

  const cloudCard = h(
    "section",
    "onboard-card onboard-cloud-card",
    h(
      "div",
      "onboard-card-head",
      h("span", "onboard-badge", icon("cloud")),
      h(
        "div",
        "",
        h("h2", "", "VicBot Cloud"),
        h("p", "", tr("无需自建主机，使用云端托管工作区", "Use a managed cloud workspace with no local setup")),
      ),
    ),
    cloudAuthPanel(false),
  );

  return h("div", "onboard-screen", topBar, h("div", "onboard-scroll", news, savedChoices(), hero, hostCard, h("div", "onboard-or", h("span", "", tr("或", "or"))), cloudCard));
}

const home = () => changeConnection("", null);

export function openConnect(given = ""): void {
  document.querySelector<HTMLDialogElement>("dialog.connect")?.close();
  // An app that still has no host can be out of date all the same, and nothing behind this window can be reached.
  const news = h("div", "onboard-news");
  const stop = subscribe(() => patch(news, isNative && !data.ready ? updates.notices!() : []));

  if (isNative && data.signedOut) {
    const node = h("dialog", "sheet connect onboarding", buildMobileOnboarding(given, news));
    node.setAttribute("aria-label", tr("连接 VicBot", "Connect to VicBot"));
    node.addEventListener("close", () => {
      stop();
      node.remove();
    });
    document.body.append(node);
    node.showModal();
    hold(node);
    return;
  }

  const node = dialog(tr("连接 VicBot", "Connect to VicBot"), news, connectForms(given), !isNative && base && h("div", "tools", button("", tr("回到这台电脑", "Back to this computer"), home)));
  node.classList.add("connect");
  node.addEventListener("close", stop);
  if (data.signedOut) hold(node);
}

/** Nothing behind this window works yet, so there is nowhere to go by closing it. */
function hold(node: HTMLDialogElement): void {
  node.oncancel = (event) => event.preventDefault();
  node.onclick = null;
  node.querySelector(".bar .btn")?.remove();
}

/** The host does not know this device, or no longer does. */
export function askPairing(code: string): void {
  if (document.querySelector("dialog.connect")) return;
  if (isNative) return openConnect();
  const switchHost = button("primary", tr("扫码连接其他主机", "Scan to connect to another host"), () => openConnect());
  const node = dialog(
    tr("先认识一下这台设备", "Pair this device first"),
    h("p", "hint", tr("在主机上运行 vic pair，把配对码填在这里。", "Run vic pair on the host, then enter the code here.")),
    form([{ name: "code", label: tr("配对码", "Pairing code"), value: code, autocomplete: "one-time-code" }], tr("配对", "Pair"), async ({ code }) => {
      await pair(code!.toUpperCase(), NAME);
    }),
    savedChoices(), switchHost,
  );
  node.classList.add("connect");
  hold(node);
}

export const connection: Section = {
  id: "connection",
  group: "host",
  title: () => tr("连接", "Connection"),
  when: () => !hosted,
  mount(host) {
    const { kind, host: at } = workspaceIdentity(base, location.origin, hosted);
    host.append(
      button('',tr('切换工作区','Switch workspace'),() => window.dispatchEvent(new Event('vicbot:workspaces'))),
      lines(
        line(
          kind === "remote" ? tr("远程主机", "Another host") : tr("这台电脑", "This computer"),
          at,
          base && (isNative ? confirmed("small", tr("断开", "Disconnect"), tr("再点一次就断开", "Press again to disconnect"), home) : action("small", tr("回到这台电脑", "Back to this computer"), home)),
        ),
      ),
      connectForms(),
    );
    return { destroy() {} };
  },
};

interface AppLinks {
  getLaunchUrl(): Promise<{ url: string } | undefined>;
  addListener(event: "appUrlOpen", handler: (event: { url: string }) => void): unknown;
}
const LAUNCH = "vicbot.launchLinkChecked";

/** A phone hands over vicbot://connect links. They fill the form; a person still presses Connect. */
export const appLinks: Service = {
  start() {
    const app = (window as Window & { Capacitor?: { Plugins?: { App?: AppLinks } } }).Capacitor?.Plugins?.App;
    if (!app) return;
    const receive = (opened?: { url: string }) => {
      if (!opened || !/^vicbot:\/\/connect\b/i.test(opened.url)) return;
      const link = new URL(opened.url).searchParams.get("link") ?? "";
      try {
        readLink(link);
        openConnect(link);
      } catch (err) {
        toast((err as Error).message);
      }
    };
    void Promise.resolve(app.addListener("appUrlOpen", receive)).catch(() => {});
    // Connecting reloads the page, and the link that launched the app is still the same afterwards.
    if (sessionStorage.getItem(LAUNCH)) return;
    sessionStorage.setItem(LAUNCH, "1");
    void app.getLaunchUrl().then(receive).catch(() => {});
  },
};
