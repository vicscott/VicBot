import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPairCode, redeemPairCode } from "../src/auth";
import { selectHarness } from "../src/engine/policy";
import { parseManifest } from "../src/harness/manifest";
import { setHarnesses, type Installed } from "../src/harness/registry";
import { harnessSettings, readHarnessState, setDisabled, setHarnessPreference, setHarnessRolePreference } from "../src/harness/state";
import { openApiDocument } from "../src/openapi";
import { routes } from "../src/server";
import { Store, useStore } from "../src/store";

const previousState = process.env.VICBOT_HARNESS_STATE;
const roots: string[] = [];
const manifests = [
  parseManifest(JSON.parse(readFileSync(join(import.meta.dir, "..", "harness", "pi.json"), "utf8"))),
  parseManifest(JSON.parse(readFileSync(join(import.meta.dir, "..", "plugins", "agents", "codex", "harness.json"), "utf8"))),
];

beforeEach(() => {
  useStore(new Store(":memory:"));
  const root = mkdtempSync(join(tmpdir(), "vicbot-harness-settings-"));
  roots.push(root);
  process.env.VICBOT_HARNESS_STATE = join(root, "harness-state.json");
  setHarnesses([]);
});

afterEach(() => {
  setHarnesses([]);
  if (previousState === undefined) delete process.env.VICBOT_HARNESS_STATE;
  else process.env.VICBOT_HARNESS_STATE = previousState;
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function installed(ids = ["pi", "codex", "omp"]): Installed[] {
  return manifests
    .filter((manifest) => ids.includes(manifest.id))
    .map((manifest) => ({ manifest, adapter: { manifest, spawn: () => { throw new Error("unused"); } }, available: true, version: "test", problem: null }));
}

type Handler = (req: Request & { params: Record<string, string> }, server: never) => Promise<Response>;

function settingsHandlers(): { GET: Handler; PUT: Handler } {
  return (routes() as unknown as Record<string, { GET: Handler; PUT: Handler }>)["/v1/harness/settings"]!;
}

function request(method: "GET" | "PUT", token?: string, body?: Record<string, unknown>): Request & { params: Record<string, string> } {
  return Object.assign(
    new Request("http://127.0.0.1:7420/v1/harness/settings", {
      method,
      headers: {
        host: "127.0.0.1:7420",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(body ? { "content-type": "application/json" } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    }),
    { params: {} },
  );
}

const remote = { requestIP: () => ({ address: "203.0.113.9" }) } as never;

test("preferences preserve approvals and disabled ids, write atomically, and revert with null", () => {
  const path = process.env.VICBOT_HARNESS_STATE!;
  writeFileSync(path, JSON.stringify({ approved: { "/plugin/harness.json": "sha" }, disabled: ["old"], preferred: {} }));

  const state = setHarnessPreference("explore", "quick", "pi");
  expect(state).toMatchObject({ approved: { "/plugin/harness.json": "sha" }, disabled: ["old"], preferred: { "explore/quick": "pi" } });
  expect(harnessSettings()).toEqual({ disabled: ["old"], preferred: { "explore/quick": "pi" }, rolePreferred: {} });
  expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject({
    approved: { "/plugin/harness.json": "sha" },
    disabled: ["old"],
    preferred: { "explore/quick": "pi" },
  });
  expect(readdirSync(join(path, "..")).filter((name) => name.endsWith(".tmp"))).toEqual([]);

  setDisabled("old", false);
  setHarnessPreference("explore", "quick", null);
  expect(readHarnessState()).toMatchObject({ approved: { "/plugin/harness.json": "sha" }, disabled: [], preferred: {} });
});

test("a missing state file is empty, while malformed state fails closed", () => {
  expect(harnessSettings()).toEqual({ disabled: [], preferred: {}, rolePreferred: {} });
  writeFileSync(process.env.VICBOT_HARNESS_STATE!, "{not json");
  expect(() => readHarnessState()).toThrow("not valid JSON");
  expect(() => harnessSettings()).toThrow("not valid JSON");
});

test("worker preferences beat manifest order but not designation, availability or required web capability", () => {
  setHarnesses(installed());
  setHarnessPreference("explore", "standard", "pi");
  expect(selectHarness({ route: "explore", effort: "standard", role: "worker" })?.manifest.id).toBe("pi");
  // Pi is the default and declares no web search; the preference falls back to it, not to Codex.
  expect(selectHarness({ route: "explore", effort: "standard", role: "worker", web: true })?.manifest.id).toBe("pi");
  expect(selectHarness({ route: "explore", effort: "standard", role: "worker", designated: "codex" })?.manifest.id).toBe("codex");
  // Rows without a role preference keep the default runtime for that role.
  expect(selectHarness({ route: "explore", effort: "standard", role: "verify" })?.manifest.id).toBe("pi");
  expect(selectHarness({ route: "explore", effort: "standard", role: "chair" })?.manifest.id).toBe("pi");

  const unavailable = installed().map((item) => (item.manifest.id === "pi" ? { ...item, available: false } : item));
  setHarnesses(unavailable);
  expect(selectHarness({ route: "explore", effort: "standard", role: "worker" })?.manifest.id).toBe("codex");
  setHarnesses(installed(["codex"]));
  expect(selectHarness({ route: "explore", effort: "standard", role: "worker" })?.manifest.id).toBe("codex");
});

test("role defaults cover every role without leaking worker route preferences into review or chair", () => {
  setHarnesses(installed());
  setHarnessPreference("explore", "standard", "codex");
  setHarnessRolePreference("worker", "pi");
  setHarnessRolePreference("verify", "pi");
  setHarnessRolePreference("chair", "codex");

  expect(selectHarness({ route: "explore", effort: "standard", role: "worker" })?.manifest.id).toBe("codex");
  expect(selectHarness({ route: "build", effort: "quick", role: "worker" })?.manifest.id).toBe("pi");
  expect(selectHarness({ route: "explore", effort: "standard", role: "verify" })?.manifest.id).toBe("pi");
  expect(selectHarness({ route: "explore", effort: "standard", role: "chair" })?.manifest.id).toBe("codex");
  expect(selectHarness({ route: "explore", effort: "standard", role: "verify", web: true })?.manifest.id).toBe("pi");
  expect(selectHarness({ route: "explore", effort: "standard", role: "verify", designated: "codex" })?.manifest.id).toBe("codex");

  const unavailable = installed().map((item) => (item.manifest.id === "pi" ? { ...item, available: false } : item));
  setHarnesses(unavailable);
  expect(selectHarness({ route: "explore", effort: "standard", role: "verify" })?.manifest.id).toBe("codex");
  setHarnessRolePreference("verify", null);
  expect(readHarnessState().rolePreferred).toEqual({ worker: "pi", chair: "codex" });
  expect(JSON.parse(readFileSync(process.env.VICBOT_HARNESS_STATE!, "utf8")).rolePreferred).toEqual({ worker: "pi", chair: "codex" });
});

test("role preferences are validated, readable by paired devices and writable only with full scope", async () => {
  const full = redeemPairCode(createPairCode("full").code, "laptop").token;
  const notify = redeemPairCode(createPairCode("notify").code, "watch").token;
  const standard = redeemPairCode(createPairCode("standard").code, "phone").token;
  type Handler = (req: Request & { params: Record<string, string> }, server: never) => Promise<Response>;
  const handlers = (routes() as unknown as Record<string, { GET: Handler; PUT: Handler }>)["/v1/harness/roles"]!;
  const request = (method: "GET" | "PUT", token: string, body?: Record<string, unknown>) => Object.assign(
    new Request("http://127.0.0.1:7420/v1/harness/roles", {
      method,
      headers: { host: "127.0.0.1:7420", authorization: `Bearer ${token}`, ...(body ? { "content-type": "application/json" } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    }),
    { params: {} },
  );

  expect((await handlers.PUT(request("PUT", standard, { role: "verify", id: "pi" }), remote)).status).toBe(403);
  const saved = await handlers.PUT(request("PUT", full, { role: "verify", id: "pi" }), remote);
  expect(saved.status).toBe(200);
  expect(await saved.json()).toEqual({ disabled: [], preferred: {}, rolePreferred: { verify: "pi" } });
  const read = await handlers.GET(request("GET", notify), remote);
  expect(read.status).toBe(200);
  expect(await read.json()).toEqual({ disabled: [], preferred: {}, rolePreferred: { verify: "pi" } });
  expect((await handlers.PUT(request("PUT", full, { role: "invalid", id: "pi" }), remote)).status).toBe(400);
  expect((await handlers.PUT(request("PUT", full, { role: "verify" }), remote)).status).toBe(400);
  expect((await handlers.PUT(request("PUT", full, { role: "verify", id: "bad id" }), remote)).status).toBe(400);
  expect((await handlers.PUT(request("PUT", full, { role: "verify", id: null }), remote)).status).toBe(200);

  writeFileSync(process.env.VICBOT_HARNESS_STATE!, JSON.stringify({ rolePreferred: { verify: "bad id" } }));
  expect(() => readHarnessState()).toThrow("invalid role preference");
  expect(() => setHarnessRolePreference("verify", "pi")).toThrow("invalid role preference");
});

test("the settings API is readable by paired devices and writable only with full scope", async () => {
  const full = redeemPairCode(createPairCode("full").code, "laptop").token;
  const standard = redeemPairCode(createPairCode("standard").code, "phone").token;
  const notify = redeemPairCode(createPairCode("notify").code, "watch").token;
  const settings = settingsHandlers();

  const read = await settings.GET(request("GET", notify), remote);
  expect(read.status).toBe(200);
  expect(await read.json()).toEqual({ disabled: [], preferred: {}, rolePreferred: {} });

  const denied = await settings.PUT(request("PUT", standard, { route: "explore", effort: "standard", id: "pi" }), remote);
  expect(denied.status).toBe(403);
  expect(((await denied.json()) as { error: string }).error).toContain("full-scope");

  const saved = await settings.PUT(request("PUT", full, { route: "explore", effort: "standard", id: "pi" }), remote);
  expect(saved.status).toBe(200);
  expect(await saved.json()).toEqual({ disabled: [], preferred: { "explore/standard": "pi" }, rolePreferred: {} });
  expect(await (await settings.GET(request("GET", notify), remote)).json()).toEqual({ disabled: [], preferred: { "explore/standard": "pi" }, rolePreferred: {} });

  expect((await settings.PUT(request("PUT", full, { route: "wrong", effort: "standard", id: "pi" }), remote)).status).toBe(400);
  expect((await settings.PUT(request("PUT", full, { route: "explore", effort: "standard" }), remote)).status).toBe(400);
  expect((await settings.PUT(request("PUT", full, { route: "explore", effort: "standard", id: "bad id" }), remote)).status).toBe(400);

  const reverted = await settings.PUT(request("PUT", full, { route: "explore", effort: "standard", id: null }), remote);
  expect(reverted.status).toBe(200);
  expect(await reverted.json()).toEqual({ disabled: [], preferred: {}, rolePreferred: {} });
});

test("read and write failures are reported as server errors", async () => {
  const full = redeemPairCode(createPairCode("full").code, "laptop").token;
  writeFileSync(process.env.VICBOT_HARNESS_STATE!, "{broken");
  const settings = settingsHandlers();

  const read = await settings.GET(request("GET", full), remote);
  expect(read.status).toBe(500);
  expect(((await read.json()) as { error: string }).error).toContain("could not read harness settings");

  const write = await settings.PUT(request("PUT", full, { route: "explore", effort: "standard", id: "pi" }), remote);
  expect(write.status).toBe(500);
  expect(((await write.json()) as { error: string }).error).toContain("could not update harness settings");
});

test("OpenAPI documents paired reads, full-scope writes and the sparse route/effort key format", () => {
  const doc = openApiDocument(routes() as unknown as Record<string, unknown>);
  const paths = doc.paths as Record<string, Record<string, Record<string, unknown>>>;
  const get = paths["/v1/harness/settings"]!.get!;
  const put = paths["/v1/harness/settings"]!.put!;
  expect(get["x-vicbot-scope"]).toBe("paired");
  expect(put["x-vicbot-scope"]).toBe("full");
  expect((get.responses as Record<string, Record<string, unknown>>)["200"]).toBeDefined();
  const schemas = (doc.components as Record<string, Record<string, unknown>>).schemas as Record<string, Record<string, unknown>>;
  expect(schemas.HarnessPreferenceInput!.required).toEqual(["route", "effort", "id"]);
  expect((schemas.HarnessSettings!.properties as Record<string, Record<string, unknown>>).preferred!.propertyNames).toEqual({
    type: "string",
    pattern: "^(?:explore|build|operate)/(?:quick|standard|deep)$",
  });
  expect((schemas.HarnessSettings!.properties as Record<string, Record<string, unknown>>).rolePreferred!.propertyNames).toEqual({
    type: "string",
    enum: ["worker", "chair", "verify", "tune", "plan"],
  });
  expect(schemas.HarnessRolePreferenceInput!.required).toEqual(["role", "id"]);
  expect((paths["/v1/harness/roles"]!.get as Record<string, unknown>)["x-vicbot-scope"]).toBe("paired");
  expect((paths["/v1/harness/roles"]!.put as Record<string, unknown>)["x-vicbot-scope"]).toBe("full");
});
