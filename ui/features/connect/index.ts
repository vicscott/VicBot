import "./connect.css";
import jsQR from "jsqr";
import { connectionBase, directAddress, relayPairLink } from "../../../src/connection";
import { buildCloudAuthUrl, capacitorBrowser, injectedCloudOrigin, openCloudAuth, rememberCloudOrigin, savedCloudOrigin, workspaceIdentity, type CloudAction } from "../../cloud";
import { folds } from "../settings/folds";
import { base, changeConnection, hosted, isNative, pair, token } from "../../core/connection";
import { button, h, patch, toast, tr } from "../../core/dom";
import type { Section, Service } from "../../core/feature";
import { action, choice, confirmed, dialog, form, line, lines } from "../../core/kit";
import { data, start, subscribe } from "../../core/store";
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
    return relayPairLink(text);
  } catch {
    throw new Error(tr("这不是 VicBot 的配对链接。", "This is not a VicBot pairing link."));
  }
}

/** Reads a pairing link through the camera or out of a picture. */
function scanner(found: (text: string) => void): HTMLElement {
  const video = h("video");
  video.muted = video.playsInline = video.hidden = true;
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
  const camera = action("", tr("扫描二维码", "Scan a code"), () => (stream ? stop() : watch()));
  const label = () => (camera.querySelector("span")!.textContent = stream ? tr("停止扫描", "Stop scanning") : tr("扫描二维码", "Scan a code"));
  const stop = () => {
    for (const track of stream?.getTracks() ?? []) track.stop();
    stream = video.srcObject = null;
    video.hidden = true;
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
    video.hidden = false;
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
  return h("div", "", video, h("div", "tools", camera, button("", tr("从相册选择", "Choose a picture"), () => picker.click())), picker);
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
    return h("div", "", h("p", "hint", tr("在主机的“设置 → 设备”里生成配对链接或二维码，在外面也能用。", "Create the link or the code under Settings, Devices on the host. It also works away from home.")), scanner(take), fields);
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
        changeConnection(to, own);
      },
    ),
  cloud() {
    const fixed = injectedCloudOrigin();
    return form(
      [
        ...(fixed ? [] : [{ name: "address", label: tr("Cloud 地址", "Cloud address"), value: savedCloudOrigin() ?? "", placeholder: "https://" }]),
        { name: "how", label: tr("要做什么", "What to do"), options: [["login", tr("登录", "Sign in")], ["register", tr("注册账户", "Create an account")]] as [string, string][] },
      ],
      tr("打开 VicBot Cloud", "Open VicBot Cloud"),
      ({ address, how }) => {
        const to = fixed ?? rememberCloudOrigin(address);
        if (!to) throw new Error(tr("请填写 VicBot Cloud 的 HTTPS 地址。", "Enter the HTTPS address of VicBot Cloud."));
        openCloudAuth(buildCloudAuthUrl(to, how as CloudAction, { returnTo: location.href, switching: data.ready }), { native: isNative, browser: capacitorBrowser() });
        toast(tr("在打开的网页里继续登录，这里的工作区不受影响。", "Go on in the page that opened. This workspace stays as it is."));
      },
    );
  },
};
type Way = keyof typeof WAYS;

function connectForms(given = ""): HTMLElement {
  const ways: [Way, string][] = [
    ...((isNative ? [["link", tr("扫码或链接", "Code or link")], ["direct", tr("地址和账号", "Address and account")]] : [["address", tr("另一台主机", "Another host")]]) as [Way, string][]),
    ["cloud", "VicBot Cloud"],
  ];
  const body = h("div");
  const show = (way: Way) => body.replaceChildren(WAYS[way](given));
  show(ways[0]![0]);
  return h("div", "connect-ways", choice<Way>("way", tr("怎么连接", "How to connect"), ways, ways[0]![0], show), body);
}

const home = () => changeConnection("", null);

export function openConnect(given = ""): void {
  document.querySelector<HTMLDialogElement>("dialog.connect")?.close();
  // An app that still has no host can be out of date all the same, and nothing behind this window can be reached.
  const news = h("div");
  const stop = subscribe(() => patch(news, isNative && !data.ready ? updates.notices!() : []));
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
  const node = dialog(
    tr("先认识一下这台设备", "Pair this device first"),
    h("p", "hint", tr("在主机上运行 vic pair，把配对码填在这里。", "Run vic pair on the host, then enter the code here.")),
    form([{ name: "code", label: tr("配对码", "Pairing code"), value: code, autocomplete: "one-time-code" }], tr("配对", "Pair"), async ({ code }) => {
      await pair(code!.toUpperCase(), NAME);
      node.close();
      await start();
    }),
    button("small", tr("连接别的主机", "Connect to another host"), () => openConnect()),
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
    const fold = folds();
    const { kind, host: at } = workspaceIdentity(base, location.origin, hosted);
    host.append(
      lines(
        line(
          kind === "remote" ? tr("远程主机", "Another host") : tr("这台电脑", "This computer"),
          at,
          base && (isNative ? confirmed("small", tr("断开", "Disconnect"), tr("再点一次就断开", "Press again to disconnect"), home) : action("small", tr("回到这台电脑", "Back to this computer"), home)),
        ),
      ),
      fold(tr("换一个工作区", "Switch workspace"), tr("每个工作区分开保存自己的凭据和还没发出的消息。", "Each workspace keeps its own credentials and unsent messages."), connectForms()),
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
