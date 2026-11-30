import { afterEach, expect, test } from "bun:test";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sha256 } from "../src/auth";
import { harnesses, loadHarnesses, reloadHarnesses, setHarnesses, type Installed } from "../src/harness/registry";
import { routes } from "../src/server";
import { Store, useStore } from "../src/store";
import type { HarnessPolicy } from "../src/harness/types";
import type { VEvent } from "../src/types";

const EXAMPLE = join(import.meta.dir, "..", "examples/harness-echo");
const dirs: string[] = [];
const previousHarnesses = process.env.VICBOT_HARNESSES;

const policy: HarnessPolicy = {
  trust: "read",
  sandbox: "read-only",
  tools: "read",
  approvals: "never",
  thinking: "low",
  network: false,
  web: false,
  maxToolCalls: 10,
  maxMinutes: 1,
  maxCost: 1,
};

afterEach(() => {
  setHarnesses([]);
  if (previousHarnesses === undefined) delete process.env.VICBOT_HARNESSES;
  else process.env.VICBOT_HARNESSES = previousHarnesses;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function pluginDir(id: string, name: string): string {
  const dir = mkdtempSync(join(tmpdir(), "vicbot-reload-"));
  dirs.push(dir);
  cpSync(EXAMPLE, dir, { recursive: true });
  const file = join(dir, "harness.json");
  const manifest = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
  manifest.id = id;
  manifest.name = name;
  writeFileSync(file, JSON.stringify(manifest));
  return dir;
}

test("a reload publishes a replacement and keeps a captured adapter usable", async () => {
  const firstDir = pluginDir("echo", "Echo");
  const secondDir = pluginDir("other", "Other");
  process.env.VICBOT_HARNESSES = "echo,other";
  const first = await loadHarnesses([firstDir]);
  const old = first[0]!;

  const [one, two] = await Promise.all([reloadHarnesses([firstDir]), reloadHarnesses([secondDir])]);
  expect(one.map((h) => h.manifest.id)).toEqual(["echo"]);
  expect(two.map((h) => h.manifest.id)).toEqual(["other"]);
  expect(harnesses().map((h) => h.manifest.id)).toEqual(["other"]);

  const run = old.adapter.spawn({ runId: "r_old", cwd: firstDir, system: null, prompt: "still here", policy, resume: null, sessionDir: firstDir });
  const texts: string[] = [];
  for await (const event of run.events) if (event.kind === "text") texts.push(event.text);
  expect(texts.join(" ")).toContain("Echo: still here");
});

test("a reload builds off to the side and a failed build preserves the registry", async () => {
  const dir = pluginDir("echo", "Echo");
  process.env.VICBOT_HARNESSES = "echo,other";
  await loadHarnesses([dir]);

  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const pending = reloadHarnesses([], async () => {
    await gate;
    return [];
  });
  expect(harnesses().map((h) => h.manifest.id)).toEqual(["echo"]);
  release();
  await pending;
  expect(harnesses()).toEqual([]);

  await loadHarnesses([dir]);
  await expect(
    reloadHarnesses([], async () => {
      throw new Error("scan failed");
    }),
  ).rejects.toThrow("scan failed");
  expect(harnesses().map((h) => h.manifest.id)).toEqual(["echo"]);
});

test("the reload route needs a full-scope device", async () => {
  const store = useStore(new Store(":memory:"));
  const token = "vb_reload_standard_token";
  store.addDevice({ id: "d_standard", name: "phone", scope: "standard", createdAt: 1, lastSeen: 1, revoked: false }, sha256(token));
  const handler = (routes() as unknown as Record<string, { POST: (req: Request, server: never) => Promise<Response> }>)["/v1/harness/reload"]!.POST;
  const request = Object.assign(
    new Request("http://127.0.0.1:7420/v1/harness/reload", {
      method: "POST",
      headers: { host: "127.0.0.1:7420", authorization: `Bearer ${token}` },
    }),
    { params: {} },
  );
  const response = await handler(request, { requestIP: () => ({ address: "203.0.113.9" }) } as never);
  expect(response.status).toBe(403);
  expect(((await response.json()) as { error: string }).error).toContain("full-scope");
});

test("a running event stream keeps its adapter across a replacement", async () => {
  const firstDir = pluginDir("echo", "Echo");
  const secondDir = pluginDir("other", "Other");
  process.env.VICBOT_HARNESSES = "echo,other";
  const first = await loadHarnesses([firstDir]);
  const old = first[0]!;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const fake: Installed = {
    ...old,
    adapter: {
      manifest: old.manifest,
      spawn: () => ({
        events: (async function* (): AsyncGenerator<VEvent> {
          yield { kind: "text", text: "before" };
          await gate;
          yield { kind: "text", text: "after" };
          yield { kind: "exit", code: 0 };
        })(),
        sessionId: () => null,
        kill: () => {},
      }),
    },
  };
  setHarnesses([fake]);
  const run = fake.adapter.spawn({ runId: "r_live", cwd: firstDir, system: null, prompt: "live", policy, resume: null, sessionDir: firstDir });
  const iterator = run.events[Symbol.asyncIterator]();
  expect((await iterator.next()).value).toMatchObject({ kind: "text", text: "before" });

  await reloadHarnesses([secondDir]);
  release();
  const after: string[] = [];
  for (let next = await iterator.next(); !next.done; next = await iterator.next()) {
    if (next.value.kind === "text") after.push(next.value.text);
  }
  expect(after).toEqual(["after"]);
});
