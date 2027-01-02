import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPairCode, redeemPairCode } from "../src/auth";
import { readConversationRows } from "../src/conversations";
import { applyEvent, corsPreflight, routes } from "../src/server";
import { db, Store, useStore } from "../src/store";
import { hostId } from "../src/workspace-summary";

type Handler = (req: Request, server: never) => Promise<Response> | Response;
type Scope = "full" | "standard" | "notify";

const remote = { requestIP: () => ({ address: "203.0.113.9" }) } as never;
const previousHome = process.env.VICBOT_HOME;
const homes: string[] = [];
let home = "";

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "vicbot-workspace-"));
  homes.push(home);
  process.env.VICBOT_HOME = home;
  useStore(new Store(":memory:"));
});

afterEach(() => {
  for (const dir of homes.splice(0)) rmSync(dir, { recursive: true, force: true });
  if (previousHome === undefined) delete process.env.VICBOT_HOME;
  else process.env.VICBOT_HOME = previousHome;
});

function device(scope: Scope): { device: string; token: string; actor: { device: string; scope: Scope } } {
  const paired = redeemPairCode(createPairCode(scope).code, `summary-${scope}`);
  return { device: paired.device.id, token: paired.token, actor: { device: paired.device.id, scope } };
}

function route(path: string): Handler {
  const entry = (routes() as Record<string, unknown>)[path] as Handler | { GET?: Handler };
  return typeof entry === "function" ? entry : entry.GET!;
}

function get(path: string, token?: string, origin?: string): Promise<Response> | Response {
  const headers: Record<string, string> = { host: "127.0.0.1:7420" };
  if (token) headers.authorization = `Bearer ${token}`;
  if (origin) headers.origin = origin;
  return route(path.split("?")[0]!)(new Request(`http://127.0.0.1:7420${path}`, { headers }), remote);
}

function summary(token: string, pin?: string): Promise<Response> | Response {
  const query = pin === undefined ? "" : `?_workspace=${encodeURIComponent(pin)}`;
  return get(`/v1/workspace${query}`, token);
}

function talk(id: string, actor: { device: string; scope: Scope }, project?: string): string {
  const made = applyEvent({ type: "talk.create", id, ...(project ? { project } : {}) }, actor) as { conversation: { id: string } };
  return made.conversation.id;
}

/** A visible host reply; the visible_thread view binds it to the conversation through its conversation_id. */
function reply(conversationId: string, kind: "say" | "report" | "card" = "report"): number {
  const row = db().addThread({ author: "host", kind, taskId: null, cardId: null, pointer: null, text: `reply ${kind}`, delivery: "sent" });
  db().db.query("UPDATE thread SET conversation_id=? WHERE id=?").run(conversationId, row.id);
  return row.id;
}

test("two paired devices can settle one approval only once, even with different request IDs", async () => {
  const first = device("full");
  const second = device("full");
  db().putCard({
    id: "shared-approval", taskId: null, kind: "approval", title: "Confirm", body: "Continue?",
    options: [{ id: "yes", label: "Yes" }, { id: "no", label: "No" }], allowText: false,
    status: "open", answer: null, createdAt: Date.now(), answeredAt: null,
  });
  const events = (routes() as unknown as Record<string, { POST: Handler }>)["/v1/events"]!;
  const answer = (who: typeof first, option: string) => events.POST(new Request(
    `http://127.0.0.1:7420/v1/events?_workspace=${encodeURIComponent(`${hostId()}:${who.device}`)}`,
    { method: "POST", headers: { host: "127.0.0.1:7420", authorization: `Bearer ${who.token}`, "content-type": "application/json" },
      body: JSON.stringify({ type: "answer", id: `answer-${option}`, cardId: "shared-approval", option }) },
  ), remote);
  expect((await answer(first, "yes")).status).toBe(200);
  const settled = db().card("shared-approval");
  expect(settled?.status).toBe("answered");
  expect((await answer(second, "no")).status).toBe(400);
  expect(db().card("shared-approval")).toEqual(settled);
});

test("hostId is random, persisted per VICBOT_HOME and survives a restart", () => {
  const first = hostId();
  expect(first).toMatch(/^[0-9a-f-]{36}$/);
  expect(hostId()).toBe(first);
  const file = join(home, "workspace.json");
  expect(existsSync(file)).toBe(true);
  expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ hostId: first });

  const otherHome = mkdtempSync(join(tmpdir(), "vicbot-workspace-other-"));
  homes.push(otherHome);
  process.env.VICBOT_HOME = otherHome;
  const other = hostId();
  expect(other).not.toBe(first);
  process.env.VICBOT_HOME = home;
  expect(hostId()).toBe(first);
});

test("the workspace summary reuses permission and read state, and ignores other devices' receipts", async () => {
  const full = device("full");
  const standard = device("standard");
  const notify = device("notify");
  const alpha = talk("alpha", full.actor);
  const recent = talk("recent", full.actor);
  const project = talk("project", full.actor, "Private project");
  const alphaOne = reply(alpha);
  reply(alpha);
  const projectReply = reply(project);
  reply(recent);

  const asFull = await summary(full.token);
  expect(asFull.status).toBe(200);
  expect(await asFull.json()).toMatchObject({ hostId: hostId(), device: full.device, unread: 4, conversationId: recent });

  const asStandard = await summary(standard.token);
  expect(asStandard.status).toBe(200);
  const standardBody = await asStandard.json() as { unread: number; conversationId?: string; pending: number; running: number };
  expect(standardBody).toMatchObject({ hostId: hostId(), device: standard.device, unread: 3, conversationId: recent });

  // A receipt is per device: reading one reply for the standard device leaves the other device's count alone.
  readConversationRows({ conversationId: alpha, rowIds: [alphaOne] }, standard.actor);
  const afterRead = await (await summary(standard.token)).json() as { unread: number };
  expect(afterRead.unread).toBe(2);
  const fullStill = await (await summary(full.token)).json() as { unread: number };
  expect(fullStill.unread).toBe(4);

  // A notify device has no read-receipt path, so unread is zero rather than another device's number.
  const asNotify = await (await summary(notify.token)).json() as { unread: number; conversationId?: string };
  expect(asNotify.unread).toBe(0);
  expect(asNotify.conversationId).toBeUndefined();
  expect(projectReply).toBeGreaterThan(0);
});

test("pending decisions prefer their conversation; running work and project talks stay visible-only", async () => {
  const full = device("full");
  const standard = device("standard");

  const running = applyEvent({ type: "task.create", id: "run", goal: "Keep working" }, full.actor) as { task: { id: string } };
  db().putTask({ ...db().task(running.task.id)!, status: "working" });

  const waitingConversation = talk("waiting", full.actor);
  const waiting = applyEvent(
    { type: "talk.convert", id: "waiting-task", conversationId: waitingConversation, expectedRevision: 1, goal: "Waiting for a person" },
    full.actor,
  ) as { conversation: { id: string }; task: { id: string } };
  db().putTask({ ...db().task(waiting.task.id)!, status: "waiting_input" });
  reply(waitingConversation);

  const projectConversation = talk("project-task-talk", full.actor, "Private project");
  const project = applyEvent(
    { type: "talk.convert", id: "project-task", conversationId: projectConversation, expectedRevision: 1, goal: "Hidden waiting" },
    full.actor,
  ) as { task: { id: string } };
  db().putTask({ ...db().task(project.task.id)!, status: "waiting_approval" });

  const fullView = await (await summary(full.token)).json() as { unread: number; running: number; pending: number; conversationId?: string };
  expect(fullView.running).toBe(1);
  expect(fullView.pending).toBe(2);
  expect(fullView.conversationId).toBe(waitingConversation);

  const standardView = await (await summary(standard.token)).json() as { unread: number; running: number; pending: number; conversationId?: string };
  expect(standardView.unread).toBe(1);
  expect(standardView.running).toBe(1);
  expect(standardView.pending).toBe(1);
  expect(standardView.conversationId).toBe(waitingConversation);

  db().putTask({ ...db().task(running.task.id)!, status: "done" });
  expect((await (await summary(full.token)).json() as { running: number }).running).toBe(0);
});

test("a pinned workspace answers matching pairs and refuses a replaced host or device", async () => {
  const standard = device("standard");
  const first = await (await summary(standard.token)).json() as { hostId: string; device: string };
  expect(first.device).toBe(standard.device);

  expect((await summary(standard.token, `${first.hostId}:${first.device}`)).status).toBe(200);

  const changed = await summary(standard.token, `${first.hostId}:d_other`);
  expect(changed.status).toBe(409);
  expect(await changed.json()).toEqual({ code: "workspace_changed", error: "Workspace changed" });

  // The same stale pin closes the stream before any event is sent.
  const stream = await get(`/v1/stream?_workspace=${encodeURIComponent(`${first.hostId}:d_other`)}`, standard.token);
  expect(stream.status).toBe(409);
  expect(await stream.json()).toEqual({ code: "workspace_changed", error: "Workspace changed" });

  // Omitting the pin remains compatible with an older client.
  expect((await summary(standard.token)).status).toBe(200);
});

test("cross-origin callers may send the attachment name header on requests and preflight", async () => {
  const standard = device("standard");
  const response = await summary(standard.token, undefined) as Response;
  const allowed = await get("/v1/workspace", standard.token, "capacitor://localhost") as Response;
  expect(allowed.status).toBe(response.status);
  expect(allowed.headers.get("access-control-allow-origin")).toBe("capacitor://localhost");
  expect(allowed.headers.get("access-control-allow-headers")).toContain("X-Vicbot-Name");

  const preflight = corsPreflight(
    new Request("http://127.0.0.1:7420/v1/attachments", {
      method: "OPTIONS",
      headers: { host: "127.0.0.1:7420", origin: "capacitor://localhost" },
    }),
  );
  expect(preflight.status).toBe(204);
  expect(preflight.headers.get("access-control-allow-headers")).toContain("X-Vicbot-Name");
  expect(preflight.headers.get("access-control-allow-origin")).toBe("capacitor://localhost");
});
