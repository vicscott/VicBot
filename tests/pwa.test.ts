import { afterEach, expect, test } from "bun:test";
import { isAllowedCrossOrigin, routes } from "../src/server";
import { timeBucketKey } from "../ui/i18n";

type Handler = () => Response;

const route = (path: string): Handler => routes()[path as keyof ReturnType<typeof routes>] as unknown as Handler;

const previousDev = process.env.VICBOT_DEV;
afterEach(() => {
  if (previousDev === undefined) delete process.env.VICBOT_DEV;
  else process.env.VICBOT_DEV = previousDev;
});

test("the web manifest is installable and uses same-origin icons", async () => {
  const res = await route("/manifest.webmanifest")();
  expect(res.status).toBe(200);
  expect(res.headers.get("content-type")).toContain("application/manifest+json");
  const m = (await res.json()) as {
    name: string;
    short_name: string;
    start_url: string;
    scope: string;
    display: string;
    theme_color: string;
    icons: { src: string; sizes: string; type: string; purpose?: string }[];
  };
  expect(m.name).toBe("VicBot");
  expect(m.short_name).toBe("VicBot");
  expect(m.start_url).toBe("/");
  expect(m.scope).toBe("/");
  expect(m.display).toBe("standalone");
  expect(m.theme_color).toBe("#ffffff");
  expect(m.icons.map((i) => i.sizes)).toEqual(expect.arrayContaining(["192x192", "512x512", "any"]));
  expect(m.icons.some((i) => i.purpose === "maskable")).toBe(true);
  for (const icon of m.icons) {
    expect(icon.src.startsWith("/icons/")).toBe(true);
    expect(route(icon.src)().status).toBe(200);
  }
});

test("icons are served with the right bytes and dimensions", async () => {
  const pngs: [string, number][] = [
    ["/icons/icon-192.png", 192],
    ["/icons/icon-512.png", 512],
    ["/icons/icon-maskable-512.png", 512],
    ["/icons/apple-touch-icon.png", 180],
  ];
  for (const [path, size] of pngs) {
    const res = route(path)();
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/png");
    expect(res.headers.get("cache-control")).toContain("max-age=86400");
    const buf = new Uint8Array(await res.arrayBuffer());
    expect([...buf.slice(0, 8)]).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);
    const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    expect(view.getUint32(16)).toBe(size);
    expect(view.getUint32(20)).toBe(size);
  }
  const svg = route("/icons/icon.svg")();
  expect(svg.headers.get("content-type")).toBe("image/svg+xml");
  expect(await svg.text()).toContain("<svg");
});

test("the service worker caches the shell but never /v1 or credentials", async () => {
  delete process.env.VICBOT_DEV;
  const res = route("/sw.js")();
  expect(res.status).toBe(200);
  expect(res.headers.get("content-type")).toContain("text/javascript");
  expect(res.headers.get("cache-control")).toBe("no-store");
  expect(res.headers.get("service-worker-allowed")).toBe("/");
  const body = await res.text();
  expect(body).toContain("vicbot-shell-");
  expect(body).toContain('url.pathname === "/v1"');
  expect(body).toContain('url.pathname.startsWith("/v1/")');
  expect(body).toContain("skipWaiting");
  expect(body).toContain("caches.keys()");
  expect(body).not.toContain("localStorage");
  expect(body).not.toContain("vicbot.token");
  expect(body).not.toContain("authorization");
});

test("development serves a worker that clears caches and unregisters", async () => {
  process.env.VICBOT_DEV = "1";
  const body = await route("/sw.js")().text();
  expect(body).toContain("registration.unregister");
  expect(body).toContain("caches.keys()");
  expect(body).not.toContain("caches.open");
});

test("the page declares the manifest, theme and Apple install metadata", async () => {
  const html = await Bun.file(new URL("../ui/index.html", import.meta.url)).text();
  expect(html).toContain('rel="manifest"');
  expect(html).toContain("manifest.webmanifest");
  expect(html).toContain('name="theme-color" content="#fffdf6"');
  expect(html).toContain('rel="apple-touch-icon"');
  expect(html).toContain("apple-touch-icon");
  expect(html).toContain("apple-mobile-web-app-capable");
  expect(html).toContain("viewport-fit=cover");
  expect(html).toContain('<script type="module" src="./main.ts">');
  expect(html).toContain('<main class="stage"');
  const main = await Bun.file(new URL("../ui/main.ts", import.meta.url)).text();
  expect(main).toContain('import "./shell.css"');
  expect(main).toContain('register("/sw.js"');

});

test("web and Capacitor bundle the same Talk and Task client with its feature styles", async () => {
  const entry = new URL("../ui/main.ts", import.meta.url).pathname;
  const built = await Bun.build({ entrypoints: [entry], target: "browser", naming: "app.[ext]" });
  expect(built.success).toBe(true);
  const css = await built.outputs.find((file) => file.path.endsWith("app.css"))?.text();
  for (const selector of [".rail", ".thread-scroll", ".task-view", ".parts-list"]) expect(css).toContain(selector);
  const mobile = await Bun.file(new URL("../scripts/build-mobile-web.ts", import.meta.url)).text();
  expect(mobile).toContain('join(UI_DIR, "main.ts")');
  expect(mobile).toContain('href="./app.css"');
});

test("CORS allowlist admits Capacitor mobile shells and refuses arbitrary web origins", () => {
  expect(isAllowedCrossOrigin("capacitor://localhost")).toBe(true);
  expect(isAllowedCrossOrigin("ionic://localhost")).toBe(true);
  expect(isAllowedCrossOrigin("http://localhost")).toBe(true);
  expect(isAllowedCrossOrigin("https://localhost")).toBe(true);
  expect(isAllowedCrossOrigin("https://evil.example")).toBe(false);
  expect(isAllowedCrossOrigin(null)).toBe(false);

  const now = new Date("2026-12-01T15:00:00").getTime();
  expect(timeBucketKey(now - 3600_000, now)).toBe("today");
  expect(timeBucketKey(now - 24 * 3600_000, now)).toBe("yesterday");
  expect(timeBucketKey(now - 4 * 86_400_000, now)).toBe("last7Days");
  expect(timeBucketKey(now - 20 * 86_400_000, now)).toBe("earlier");
});
