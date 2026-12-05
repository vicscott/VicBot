import { afterEach, beforeEach, expect, test } from "bun:test";
import { createPairCode, redeemPairCode } from "../src/auth";
import {
  assertBrowserUrl,
  browserPrompt,
  browserRequestAllowed,
  browserRequestBlocked,
  browserView,
  closeBrowsers,
  formatSnapshot,
  grantBrowser,
  grantFor,
  revokeBrowserRun,
  revokeBrowserTask,
  runBrowserAction,
  setBrowserDriverFactory,
  setTaskBrowser,
  type Driver,
  type RawSnapshot,
  type RefTarget,
} from "../src/browser";
import { BROWSER } from "../src/config";
import { createTask } from "../src/engine/create";
import { wake } from "../src/engine/loop";
import { observationRecord } from "../src/evidence";
import { parseManifest } from "../src/harness/manifest";
import { harnesses, setHarnesses } from "../src/harness/registry";
import { applyEvent, routes } from "../src/server";
import { db, Store, useStore } from "../src/store";
import { seedTemplates } from "../src/templates";
import type { Task, VEvent } from "../src/types";

const publicLookup = async () => [{ address: "93.184.216.34" }];

beforeEach(() => {
  useStore(new Store(":memory:"));
  // Tests exercise the action path, not the resolver. example.com is treated as an explicit
  // allowlist entry so the suite never depends on the network.
  if (!BROWSER.allowedHosts.includes("example.com")) BROWSER.allowedHosts.push("example.com");
});

afterEach(async () => {
  await closeBrowsers();
  setBrowserDriverFactory(null);
  const index = BROWSER.allowedHosts.indexOf("example.com");
  if (index >= 0) BROWSER.allowedHosts.splice(index, 1);
});

const element = (index: number, tag: string, label: string, href: string | null = null) => ({
  index,
  tag,
  type: tag === "input" ? "email" : null,
  label,
  text: label,
  href,
  placeholder: null,
  filled: false,
  sensitive: null,
  disabled: false,
  checked: null,
});

class FakeDriver implements Driver {
  calls: string[] = [];
  url = "about:blank";
  title = "";

  async goto(url: string) {
    this.url = url;
    this.title = "Example Domain";
    this.calls.push(`goto ${url}`);
    return { status: 200 };
  }
  async snapshot(): Promise<RawSnapshot> {
    return {
      url: this.url,
      title: this.title,
      frames: [{ url: this.url, text: "Example page text", elements: [element(0, "a", "Home", "/home"), element(1, "button", "Subscribe")], truncated: false }],
    };
  }
  async click(ref: RefTarget) {
    this.calls.push(`click ${ref.frame}:${ref.index}`);
  }
  async fill(ref: RefTarget, text: string) {
    this.calls.push(`fill ${ref.frame}:${ref.index} ${text}`);
  }
  async select(ref: RefTarget, value: string) {
    this.calls.push(`select ${ref.frame}:${ref.index} ${value}`);
  }
  async press(key: string, ref?: RefTarget) {
    this.calls.push(ref ? `press ${key} ${ref.frame}:${ref.index}` : `press ${key}`);
  }
  async back() {
    this.calls.push("back");
    return true;
  }
  async reload() {
    this.calls.push("reload");
  }
  async waitForText(text: string) {
    this.calls.push(`wait ${text}`);
    return true;
  }
  async screenshot(path: string) {
    this.calls.push(`screenshot ${path}`);
    return { width: 1280, height: 900 };
  }
  async status() {
    return { url: this.url, title: this.title, pages: [{ index: 0, url: this.url, title: this.title, active: true }] };
  }
  async switchTo(index: number) {
    this.calls.push(`switch ${index}`);
  }
  async close() {
    this.calls.push("close");
  }
}

const task = (route: "explore" | "build" | "operate" = "build"): Task => createTask({ goal: "Open the account page", route, effort: "standard" });
const useFake = (): FakeDriver => {
  const driver = new FakeDriver();
  setBrowserDriverFactory(async () => driver);
  return driver;
};

test("the URL policy allows public http(s) and refuses local, private, credential and non-http targets", async () => {
  expect((await assertBrowserUrl("https://example.com/docs", publicLookup)).hostname).toBe("example.com");
  expect((await assertBrowserUrl("http://93.184.216.34/", publicLookup)).hostname).toBe("93.184.216.34");
  for (const bad of [
    "http://127.0.0.1/",
    "http://[::1]/",
    "http://192.168.1.2/",
    "http://169.254.169.254/latest/meta-data",
    "http://localhost/",
    "http://printer.local/",
    "http://10.0.0.5/",
    "file:///etc/passwd",
    "javascript:alert(1)",
    "data:text/html,hi",
    "https://user:pass@example.com/",
  ]) {
    await expect(assertBrowserUrl(bad, publicLookup), bad).rejects.toThrow();
  }
  await expect(assertBrowserUrl("https://rebind.example/", async () => [{ address: "10.0.0.5" }])).rejects.toThrow(/private/);
  await expect(assertBrowserUrl("https://missing.example/", async () => {
    throw new Error("nx");
  })).rejects.toThrow(/resolve/);
});

test("subresource checks block private http(s) hosts but leave data: and blob: alone", async () => {
  expect(browserRequestBlocked("http://10.0.0.1/pixel.png")).toBe(true);
  expect(browserRequestBlocked("http://localhost:8080/x")).toBe(true);
  expect(browserRequestBlocked("https://example.com/x.js")).toBe(false);
  expect(browserRequestBlocked("data:image/png;base64,AA")).toBe(false);
  expect(browserRequestBlocked("blob:https://example.com/abc")).toBe(false);

  // The async decision resolves names too, so a public host pointing at the LAN is refused.
  expect(await browserRequestAllowed("https://example.com/x.js", publicLookup)).toBe(true);
  expect(await browserRequestAllowed("https://rebind.example/x.js", async () => [{ address: "10.0.0.5" }])).toBe(false);
  expect(await browserRequestAllowed("data:image/png;base64,AA")).toBe(true);
  expect(await browserRequestAllowed("file:///etc/passwd")).toBe(false);
});

test("a snapshot numbers refs globally across frames and states the mode", () => {
  const snapshot: RawSnapshot = {
    url: "https://example.com/",
    title: "Example Domain",
    frames: [
      { url: "https://example.com/", text: "Main page text", elements: [element(0, "a", "Home", "/home")], truncated: false },
      { url: "https://example.com/widget", text: "Widget text", elements: [element(0, "button", "Send"), element(1, "input", "Email")], truncated: false },
    ],
  };
  const act = formatSnapshot(snapshot, { act: true });
  expect(act.text).toContain("Mode: act");
  expect(act.text).toContain("Main page text");
  expect(act.text).toContain("Widget text");
  expect([...act.refs.keys()]).toEqual(["e1", "e2", "e3"]);
  expect(act.refs.get("e2")).toMatchObject({ frame: 1, index: 0 });
  expect(act.refs.get("e3")).toMatchObject({ frame: 1, index: 1 });
  expect(act.text).toContain('[a · frame 1] "Home"');
  expect(act.text).toContain('[input email · frame 2] "Email"');

  const read = formatSnapshot(snapshot, { act: false });
  expect(read.text).toContain("Mode: read-only");
});

test("a snapshot caps its text and says so", () => {
  const snapshot: RawSnapshot = {
    url: "https://example.com/",
    title: "Long",
    frames: [{ url: "https://example.com/", text: "x".repeat(12_000), elements: [], truncated: true }],
  };
  const formatted = formatSnapshot(snapshot, { act: true, maxChars: 1000 });
  expect(formatted.text).toContain("(truncated)");
  expect(formatted.text.length).toBeLessThan(6000);
});

test("a browser grant is bound to one run, expires, and reports its spent actions", () => {
  const issued = grantBrowser({ taskId: "t_one", runId: "r_one", act: true, limit: 4 })!;
  expect(issued.env.VICBOT_BROWSER_TOKEN).toBe(issued.token);
  expect(issued.env.VICBOT_BROWSER_URL).toContain("/v1/browser");
  expect(grantFor(issued.token)?.taskId).toBe("t_one");
  expect(grantFor("vbb_nope")).toBeNull();
  const grant = grantFor(issued.token)!;
  grant.used = 3;
  expect(revokeBrowserRun("r_one")).toBe(3);
  expect(grantFor(issued.token)).toBeNull();

  const second = grantBrowser({ taskId: "t_two", runId: "r_two", act: false, limit: 2 })!;
  const expiring = grantFor(second.token)!;
  expiring.createdAt = Date.now() - BROWSER.grantMs - 1;
  expect(grantFor(second.token)).toBeNull();
  revokeBrowserTask("t_two");
});

test("open, click and snapshot run through the driver and are recorded and counted", async () => {
  const driver = useFake();
  const t = task();
  const issued = grantBrowser({ taskId: t.id, runId: "r_flow", act: true, limit: 3 })!;
  const grant = grantFor(issued.token);
  const ctx = (action: string, input: Record<string, unknown>) => ({ action, input, task: db().task(t.id)!, runId: "r_flow", act: true, grant, origin: "grant" as const });

  const opened = await runBrowserAction(ctx("open", { url: "https://example.com" }));
  expect(opened.text).toContain("Example Domain");
  expect(opened.text).toContain("Mode: act");
  expect(opened.refs).toBe(2);
  const clicked = await runBrowserAction(ctx("click", { ref: "e1" }));
  expect(driver.calls).toContain("click 0:0");
  expect(clicked.text).toContain("Example Domain");
  await runBrowserAction(ctx("snapshot", {}));
  await expect(runBrowserAction(ctx("snapshot", {}))).rejects.toThrow(/allowance/);
  expect(revokeBrowserRun("r_flow")).toBe(3);

  const events = db().events(t.id);
  expect(events.filter((e) => e.event.kind === "tool" && e.event.name === "browser.open" && e.event.phase === "start")).toHaveLength(1);
  expect(events.filter((e) => e.event.kind === "tool" && e.event.name === "browser.click" && e.event.phase === "end")).toHaveLength(1);
  const sources = events.filter((e) => e.event.kind === "source");
  expect(sources).toHaveLength(1);
  expect(sources[0]!.event).toMatchObject({ url: "https://example.com/", tool: "browser.open" });
  expect(browserView().sessions.some((s) => s.taskId === t.id)).toBe(true);
});

test("recorded activity hands a reviewer the browser actions and page observations", async () => {
  useFake();
  const t = task();
  const issued = grantBrowser({ taskId: t.id, runId: "r_obs", act: true, limit: 5 })!;
  const grant = grantFor(issued.token);
  const ctx = (action: string, input: Record<string, unknown>) => ({ action, input, task: db().task(t.id)!, runId: "r_obs", act: true, grant, origin: "grant" as const });
  await runBrowserAction(ctx("open", { url: "https://example.com" }));
  await runBrowserAction(ctx("snapshot", {}));
  revokeBrowserRun("r_obs");

  const record = observationRecord(t.id);
  expect(record).toContain("## Recorded activity");
  expect(record).toContain("browser.open");
  expect(record).toContain("https://example.com/");
  expect(record).toContain('"Example Domain"');
  expect(record).toContain("Example page text");
  expect(record).toContain("r_obs");

  // A review run's own reading never re-enters the record, and a missing task has nothing to show.
  db().putRun({
    id: "r_verify",
    taskId: t.id,
    harness: "pi",
    sessionId: null,
    purpose: "verify",
    effort: "standard",
    trust: "read",
    status: "ended",
    outcome: null,
    initiator: "engine",
    toolCalls: 1,
    usage: { input: 0, output: 0, cacheRead: 0, cost: 0 },
    templateRole: "verify",
    templateVersion: 1,
    templateHash: "x",
    promptKind: "bundle",
    verdict: null,
    verdictSource: null,
    final: null,
    startedAt: Date.now(),
    endedAt: Date.now(),
  });
  db().event(t.id, "r_verify", { kind: "tool", id: "b", name: "browser.open", phase: "end", input: "https://review-only.example/", ok: true });
  expect(observationRecord(t.id)).not.toContain("review-only.example");
  expect(observationRecord("t_missing")).toBe("");

  // A URL named by a non-browser tool is a mention, not an observation, and is labeled as such.
  db().event(t.id, "r_obs", { kind: "tool", id: "w1", name: "web_search", phase: "end", input: '{"query":"see https://arxiv.org/abs/1706.03762"}', ok: true });
  const withMention = observationRecord(t.id);
  expect(withMention).toContain("URLs in tool calls");
  expect(withMention).toContain("arxiv.org/abs/1706.03762");
  expect(withMention).toContain("not proof of a fetch");
});

test("a read-trust task may look but not click or type", async () => {
  const driver = useFake();
  const t = task("explore");
  expect(t.trust).toBe("read");
  const issued = grantBrowser({ taskId: t.id, runId: "r_read", act: false, limit: 5 })!;
  const grant = grantFor(issued.token);
  const ctx = (action: string, input: Record<string, unknown>) => ({ action, input, task: db().task(t.id)!, runId: "r_read", act: false, grant, origin: "grant" as const });

  const opened = await runBrowserAction(ctx("open", { url: "https://example.com" }));
  expect(opened.text).toContain("Mode: read-only");
  await expect(runBrowserAction(ctx("click", { ref: "e1" }))).rejects.toThrow(/read-only/);
  await expect(runBrowserAction(ctx("fill", { ref: "e1", text: "secret" }))).rejects.toThrow(/read-only/);
  expect(driver.calls.some((call) => call.startsWith("click") || call.startsWith("fill"))).toBe(false);
  revokeBrowserRun("r_read");
});

test("payment and password fields are marked and cannot be filled", async () => {
  class SensitiveDriver extends FakeDriver {
    override async snapshot(): Promise<RawSnapshot> {
      return {
        url: this.url,
        title: this.title,
        frames: [
          {
            url: this.url,
            text: "Checkout",
            truncated: false,
            elements: [
              { ...element(0, "input", "Card number"), type: "text", sensitive: "payment" as const },
              { ...element(1, "input", "Password"), type: "password", sensitive: "password" as const },
            ],
          },
        ],
      };
    }
  }
  const driver = new SensitiveDriver();
  setBrowserDriverFactory(async () => driver);
  const t = task();
  const issued = grantBrowser({ taskId: t.id, runId: "r_pay", act: true, limit: 5 })!;
  const grant = grantFor(issued.token);
  const ctx = (action: string, input: Record<string, unknown>) => ({ action, input, task: db().task(t.id)!, runId: "r_pay", act: true, grant, origin: "grant" as const });

  const opened = await runBrowserAction(ctx("open", { url: "https://example.com" }));
  expect(opened.text).toContain("PAYMENT");
  expect(opened.text).toContain("password");
  await expect(runBrowserAction(ctx("fill", { ref: "e1", text: "4242-should-not-be-typed" }))).rejects.toThrow(/payment/);
  await expect(runBrowserAction(ctx("fill", { ref: "e2", text: "secret-should-not-be-typed" }))).rejects.toThrow(/password/);
  expect(driver.calls.some((call) => call.startsWith("fill"))).toBe(false);
  expect(JSON.stringify(db().events(t.id))).not.toContain("4242-should-not-be-typed");
  revokeBrowserRun("r_pay");
});

test("one ceiling covers harness calls and browser actions", async () => {
  useFake();
  const t = task();
  let harness = 2;
  const issued = grantBrowser({ taskId: t.id, runId: "r_cap", act: true, limit: 4, harnessCalls: () => harness })!;
  const grant = grantFor(issued.token);
  const ctx = (action: string, input: Record<string, unknown>) => ({ action, input, task: db().task(t.id)!, runId: "r_cap", act: true, grant, origin: "grant" as const });

  await runBrowserAction(ctx("open", { url: "https://example.com" }));
  await runBrowserAction(ctx("snapshot", {}));
  await expect(runBrowserAction(ctx("snapshot", {}))).rejects.toThrow(/used up/);
  harness = 0;
  await runBrowserAction(ctx("snapshot", {}));
  expect(issued.spent()).toBe(3);
  revokeBrowserRun("r_cap");
});

test("the fill text never enters the transcript", async () => {
  const driver = useFake();
  const t = task();
  const issued = grantBrowser({ taskId: t.id, runId: "r_secret", act: true, limit: 5 })!;
  const grant = grantFor(issued.token);
  const ctx = (action: string, input: Record<string, unknown>) => ({ action, input, task: db().task(t.id)!, runId: "r_secret", act: true, grant, origin: "grant" as const });
  await runBrowserAction(ctx("open", { url: "https://example.com" }));
  await runBrowserAction(ctx("fill", { ref: "e2", text: "hunter2-should-not-be-recorded" }));
  const events = JSON.stringify(db().events(t.id));
  expect(events).not.toContain("hunter2-should-not-be-recorded");
  expect(events).toContain("browser.fill");
  revokeBrowserRun("r_secret");
});

test("manual handoff pauses a visible browser until the paired person resumes it", async () => {
  const driver = useFake();
  const t = task("operate");
  setTaskBrowser(t.id, true, "headful");
  const issued = grantBrowser({ taskId: t.id, runId: "r_handoff", act: true, limit: 8 })!;
  const grant = grantFor(issued.token);
  const ctx = (action: string, input: Record<string, unknown>) => ({ action, input, task: db().task(t.id)!, runId: "r_handoff", act: true, grant, origin: "grant" as const });

  await runBrowserAction(ctx("open", { url: "https://example.com" }));
  await expect(runBrowserAction(ctx("handoff", { reason: "payment" }))).rejects.toThrow(/handoff reason/);
  const paused = await runBrowserAction(ctx("handoff", { reason: "mfa" }));
  expect(paused.text).toContain("Manual handoff active: mfa");
  expect(paused.text).toContain("visible");
  expect(paused.text).toContain("paused");
  expect(paused.text).toContain("resume");
  expect(paused.handoff).toMatchObject({ reason: "mfa", url: "https://example.com/", title: "Example Domain" });
  expect(typeof paused.handoff?.requestedAt).toBe("number");
  expect(browserView().sessions.find((session) => session.taskId === t.id)?.handoff).toEqual(paused.handoff);

  const before = driver.calls.filter((call) => call.startsWith("click") || call.startsWith("fill"));
  await expect(runBrowserAction(ctx("click", { ref: "e1" }))).rejects.toThrow(/manual handoff is active/);
  await expect(runBrowserAction(ctx("fill", { ref: "e2", text: "not-recorded" }))).rejects.toThrow(/manual handoff is active/);
  await expect(runBrowserAction(ctx("reset", {}))).rejects.toThrow(/manual handoff is active/);
  expect(driver.calls.filter((call) => call.startsWith("click") || call.startsWith("fill"))).toEqual(before);
  expect(driver.calls).not.toContain("close");

  const status = await runBrowserAction(ctx("status", {}));
  expect(status.text).toContain("Manual handoff: mfa");
  expect(status.text).toContain("Agent actions are paused");
  expect(status.handoff).toEqual(paused.handoff);
  await expect(runBrowserAction(ctx("resume", {}))).rejects.toThrow(/paired-person action/);

  const personCtx = (action: string, input: Record<string, unknown>) => ({ action, input, task: db().task(t.id)!, runId: null, act: true, grant: null, origin: "device" as const });
  const resumed = await runBrowserAction(personCtx("resume", {}));
  expect(resumed.text).toContain("Manual handoff ended");
  expect(resumed.text).toContain("not verified");
  expect(resumed.handoff).toBeNull();
  await runBrowserAction(ctx("click", { ref: "e1" }));
  expect(driver.calls).toContain("click 0:0");

  const events = db().events(t.id).map((event) => event.event);
  expect(events.some((event) => event.kind === "tool" && event.phase === "end" && event.name === "browser.handoff" && event.ok)).toBe(true);
  expect(events.some((event) => event.kind === "tool" && event.phase === "end" && event.name === "browser.resume" && event.ok)).toBe(true);
  expect(JSON.stringify(events)).toContain('"input":"paired-device"');
  expect(JSON.stringify(db().events(t.id))).not.toContain("not-recorded");
  revokeBrowserRun("r_handoff");
});

test("manual handoff refuses a headless session and says how to make it visible", async () => {
  const driver = useFake();
  const t = task();
  const issued = grantBrowser({ taskId: t.id, runId: "r_headless_handoff", act: true, limit: 4 })!;
  const grant = grantFor(issued.token);
  const ctx = (action: string, input: Record<string, unknown>) => ({ action, input, task: db().task(t.id)!, runId: "r_headless_handoff", act: true, grant, origin: "grant" as const });

  await runBrowserAction(ctx("open", { url: "https://example.com" }));
  await expect(runBrowserAction(ctx("handoff", { reason: "mfa" }))).rejects.toThrow(new RegExp(`vic browser ${t.id} headful`));
  const status = await runBrowserAction(ctx("status", {}));
  expect(status.text).not.toContain("Manual handoff:");
  expect(driver.calls).not.toContain("click 0:0");
  revokeBrowserRun("r_headless_handoff");
});

test("the paired handoff button answers the waiting card and wakes the same task once", async () => {
  useFake();
  seedTemplates();
  const previous = harnesses();
  const manifest = parseManifest({
    id: "browser-flow", name: "Browser flow", protocol: "1.0",
    entry: { kind: "stdio", cmd: ["true"] }, routes: ["operate"], roles: ["worker"],
  });
  const taskId = createTask({
    goal: "Open the test portal and report the confirmation", route: "operate", effort: "standard",
    designated: manifest.id, contract: { artifacts: [], constraints: [], acceptance: [] },
    meta: { browser: "1", browserMode: "headful" },
  }).id;
  let turns = 0;
  setHarnesses([{
    manifest, available: true, version: "test", problem: null,
    adapter: {
      manifest,
      spawn(spec) {
        const events = async function* (): AsyncGenerator<VEvent> {
          const grant = grantFor(spec.env?.VICBOT_BROWSER_TOKEN ?? null)!;
          const act = (action: string, input: Record<string, unknown>) =>
            runBrowserAction({ action, input, task: db().task(taskId)!, runId: spec.runId, act: true, grant, origin: "grant" });
          if (++turns === 1) {
            await act("open", { url: "https://example.com" });
            await act("handoff", { reason: "mfa" });
          } else {
            expect((await act("status", {})).handoff).toBeNull();
            expect(spec.prompt).toContain("Inspect the page to verify the result");
          }
          yield { kind: "text", text: 'Portal state checked.\n<verdict>{"decision":"pass","reason":"result recorded"}</verdict>' };
          yield { kind: "exit", code: 0 };
        };
        return { events: events(), sessionId: () => null, kill: () => {} };
      },
    },
  }]);
  try {
    db().enqueue(taskId, "start", { initiator: "person" });
    await wake(taskId, db().claimInbox(taskId));
    expect(db().task(taskId)?.status).toBe("waiting_input");
    const card = db().cards({ taskId, open: true })[0]!;
    expect(card.data?.reason).toBe("mfa");
    expect(() => applyEvent({ type: "answer", cardId: card.id, option: "resume-browser" }, { scope: "full", device: "test" })).toThrow(/browser action/);
    type Handler = (req: Request & { params: { action: string } }, server: never) => Promise<Response>;
    const handler = (routes()["/v1/browser/:action"] as { POST: Handler }).POST;
    const server = { requestIP: () => null } as never;
    const resume = async (scope: "standard" | "notify", cardId: string) => {
      const { token } = redeemPairCode(createPairCode(scope).code, "test device");
      const request = new Request("http://127.0.0.1:7420/v1/browser/resume", {
        method: "POST", headers: { host: "127.0.0.1:7420", authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ taskId, cardId }),
      });
      return handler(Object.assign(request, { params: { action: "resume" } }), server);
    };
    expect((await resume("notify", card.id)).status).toBe(403);
    expect((await resume("standard", "stale-card")).status).toBe(400);
    expect((await resume("standard", card.id)).status).toBe(200);
    expect((await resume("standard", card.id)).status).toBe(400);
    expect(db().card(card.id)?.status).toBe("answered");
    const inbox = db().claimInbox(taskId);
    expect(inbox.filter((event) => event.kind === "answer")).toHaveLength(1);
    await wake(taskId, inbox);
    expect(turns).toBe(2);
    expect(db().task(taskId)?.status).toBe("done");
  } finally {
    setHarnesses(previous);
  }
});

test("status does not start a browser, and close then status are safe", async () => {
  let starts = 0;
  setBrowserDriverFactory(async () => {
    starts += 1;
    return new FakeDriver();
  });
  const t = task();
  const status = await runBrowserAction({ action: "status", input: {}, task: t, runId: null, act: true, grant: null, origin: "device" });
  expect(status.text).toContain("No browser session");
  expect(starts).toBe(0);
  const closed = await runBrowserAction({ action: "close", input: {}, task: t, runId: null, act: true, grant: null, origin: "device" });
  expect(closed.ok).toBe(true);
  expect(starts).toBe(0);
});

test("the browser switch is per task, is inherited by children, and drives the prompt", () => {
  const t = createTask({ goal: "Open the billing page", route: "operate", effort: "standard" });
  expect(browserPrompt(t)).toBe("");
  const on = setTaskBrowser(t.id, true, "headful");
  expect(on.meta.browser).toBe("1");
  expect(on.meta.browserMode).toBe("headful");
  const prompt = browserPrompt(on);
  expect(prompt).toContain("browser-cli.ts");
  expect(prompt).toContain("snapshot");
  expect(prompt).toContain("card");
  expect(prompt).toContain("handoff");
  expect(prompt).toContain("resume");
  expect(prompt).toContain("I’ve completed it");
  expect(prompt).toContain("status --json");
  expect(prompt).toContain("Do not run resume yourself");
  expect(prompt).not.toContain("supply the verification code");
  expect(prompt).not.toContain("read-only");

  const child = createTask({ goal: "Read the invoice", parent: on, route: "explore", effort: "quick" });
  expect(child.meta.browser).toBe("1");
  expect(child.meta.browserMode).toBe("headful");
  const readOnly = browserPrompt(child);
  expect(readOnly).toContain("read-only");
  expect(readOnly).toContain("handoff");

  const off = setTaskBrowser(t.id, false);
  expect(off.meta.browser).toBeUndefined();
  expect(off.meta.browserMode).toBeUndefined();
  expect(browserPrompt(off)).toBe("");
});

test("unknown actions and stale refs fail with a useful message", async () => {
  useFake();
  const t = task();
  await expect(runBrowserAction({ action: "eval", input: {}, task: t, runId: null, act: true, grant: null, origin: "device" })).rejects.toThrow(/unknown browser action/);
  const opened = await runBrowserAction({ action: "open", input: { url: "https://example.com" }, task: t, runId: null, act: true, grant: null, origin: "device" });
  expect(opened.refs).toBe(2);
  await expect(runBrowserAction({ action: "click", input: { ref: "e99" }, task: t, runId: null, act: true, grant: null, origin: "device" })).rejects.toThrow(/latest snapshot/);
  await expect(runBrowserAction({ action: "open", input: {}, task: t, runId: null, act: true, grant: null, origin: "device" })).rejects.toThrow(/url is required/);
});
