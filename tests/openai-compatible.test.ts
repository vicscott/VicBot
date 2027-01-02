import { afterEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { builtInIds, loadHarnesses, probe, setHarnesses } from "../src/harness/registry";
import { create, settings } from "../src/harness/openai-compatible";
import { parseManifest } from "../src/harness/manifest";
import type { HarnessPolicy, HarnessRun, RunSpec } from "../src/harness/types";
import type { FetchedPage } from "../src/retrieval";
import type { VEvent } from "../src/types";

const ROOT = resolve(import.meta.dir, "..");
const manifest = parseManifest(JSON.parse(readFileSync(join(ROOT, "harness/openai-compatible.json"), "utf8")));
const ENV_KEYS = ["VICBOT_MODEL_BASE_URL", "VICBOT_MODEL_TOKEN", "VICBOT_MODEL_NAME", "OPENAI_API_KEY", "VICBOT_HARNESSES"] as const;
const saved = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
const encoder = new TextEncoder();

afterEach(() => {
  for (const key of ENV_KEYS) {
    const value = saved[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  setHarnesses([]);
});

function useProxy(port: number, token = "ephemeral-scoped-token", model = "newapi/model"): void {
  process.env.VICBOT_MODEL_BASE_URL = `http://127.0.0.1:${port}/v1`;
  process.env.VICBOT_MODEL_TOKEN = token;
  process.env.VICBOT_MODEL_NAME = model;
}

function policy(overrides: Partial<HarnessPolicy> = {}): HarnessPolicy {
  return {
    trust: "read",
    sandbox: "read-only",
    tools: "read",
    approvals: "never",
    thinking: "low",
    network: false,
    web: false,
    maxToolCalls: 8,
    maxMinutes: 1,
    maxCost: 1,
    ...overrides,
  };
}

function spec(overrides: Partial<RunSpec> = {}): RunSpec {
  return {
    runId: "r-openai",
    cwd: "/tmp",
    system: "STABLE CONTEXT",
    prompt: "Answer the question",
    policy: policy(),
    resume: null,
    sessionDir: "/tmp/sessions",
    ...overrides,
  };
}

function sse(payload: unknown): string {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

function stream(chunks: string[]): Response {
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
        controller.close();
      },
    }),
    { headers: { "content-type": "text/event-stream" } },
  );
}

async function collect(run: HarnessRun): Promise<VEvent[]> {
  const events: VEvent[] = [];
  for await (const event of run.events) events.push(event);
  return events;
}

async function nextWithin<T>(promise: Promise<T>, ms = 1500): Promise<T> {
  return Promise.race([promise, Bun.sleep(ms).then(() => { throw new Error("timed out"); })]);
}

test("settings needs all three model values and builds the /v1 chat completions endpoint", () => {
  for (const key of ENV_KEYS) delete process.env[key];
  expect(settings()).toBeNull();
  process.env.OPENAI_API_KEY = "upstream-secret";
  expect(settings()).toBeNull();

  process.env.VICBOT_MODEL_BASE_URL = "http://127.0.0.1:4100/v1/";
  process.env.VICBOT_MODEL_TOKEN = "  ephemeral-scoped-token  ";
  process.env.VICBOT_MODEL_NAME = "  newapi/model  ";
  expect(settings()).toEqual({
    endpoint: "http://127.0.0.1:4100/v1/chat/completions",
    token: "ephemeral-scoped-token",
    model: "newapi/model",
  });

  process.env.VICBOT_MODEL_BASE_URL = "http://api.example.com/v1";
  expect(settings()).toBeNull();
  process.env.VICBOT_MODEL_BASE_URL = "https://api.example.com/v1";
  expect(settings()?.endpoint).toBe("https://api.example.com/v1/chat/completions");
  process.env.VICBOT_MODEL_BASE_URL = "http://127.0.0.1:4100/v1?token=leak";
  expect(settings()).toBeNull();
});

test("the manifest is discoverable only when named, and probes the configured model", async () => {
  expect(manifest.id).toBe("openai-compatible");
  expect(manifest.entry).toEqual({ kind: "in-process", module: "openai-compatible", cmd: ["openai-compatible"] });
  expect(manifest.capabilities).toMatchObject({ system: "append", web: true, usage: "per-request", resume: "none" });
  expect(manifest.routes).toEqual(["explore", "build", "operate"]);
  expect(builtInIds()).toContain("openai-compatible");

  delete process.env.VICBOT_MODEL_BASE_URL;
  delete process.env.VICBOT_MODEL_TOKEN;
  delete process.env.VICBOT_MODEL_NAME;
  const missing = await probe(manifest);
  expect(missing.available).toBe(false);
  expect(missing.problem).toContain("VICBOT_MODEL_BASE_URL");

  process.env.VICBOT_MODEL_BASE_URL = "http://127.0.0.1:4100/v1";
  process.env.VICBOT_MODEL_TOKEN = "ephemeral-scoped-token";
  process.env.VICBOT_MODEL_NAME = "newapi/model";
  expect(await probe(manifest)).toEqual({ available: true, version: "newapi/model", problem: null });

  process.env.VICBOT_HARNESSES = "openai-compatible";
  const loaded = await loadHarnesses([join(ROOT, "harness")]);
  expect(loaded.map((h) => h.manifest.id)).toEqual(["openai-compatible"]);
  expect(loaded[0]?.available).toBe(true);
});

test("streamed reasoning, answer and usage arrive as one answer with the configured credentials", async () => {
  const requests: { body: Record<string, unknown>; auth: string | null }[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      requests.push({ body: (await request.json()) as Record<string, unknown>, auth: request.headers.get("authorization") });
      return stream([
        `data: {"model":"newapi/model","choices":[{"index":0,"delta":{"role":"assistant","reasoning_content":"checking `,
        `sources"}}]}\n\n`,
        sse({ choices: [{ index: 0, delta: { content: "The answer " } }] }),
        sse({ choices: [{ index: 0, delta: { content: "is 42." }, finish_reason: "stop" }] }),
        sse({ choices: [], usage: { prompt_tokens: 123, completion_tokens: 45, prompt_tokens_details: { cached_tokens: 20 } } }),
        "data: [DONE]\n\n",
      ]);
    },
  });
  useProxy(server.port!);
  process.env.OPENAI_API_KEY = "upstream-secret";
  try {
    const events = await collect(create(manifest).spawn(spec()));
    expect(requests).toHaveLength(1);
    expect(requests[0]?.auth).toBe("Bearer ephemeral-scoped-token");
    expect(requests[0]?.body).toMatchObject({
      model: "newapi/model",
      stream: true,
      stream_options: { include_usage: true },
      messages: [
        { role: "system", content: "STABLE CONTEXT" },
        { role: "user", content: "Answer the question" },
      ],
    });
    expect(requests[0]?.body.tools).toBeUndefined();
    expect(JSON.stringify(requests)).not.toContain("upstream-secret");

    expect(events.filter((event) => event.kind === "thinking").map((event) => (event.kind === "thinking" ? event.text : "")).join(" ")).toContain("checking sources");
    expect(events.find((event) => event.kind === "text")).toEqual({ kind: "text", text: "The answer is 42." });
    expect(events.find((event) => event.kind === "usage")).toEqual({
      kind: "usage",
      input: 123,
      output: 45,
      cacheRead: 20,
      cost: 0,
      costReported: false,
      model: "newapi/model",
    });
    expect(events.at(-1)).toEqual({ kind: "exit", code: 0 });
  } finally {
    server.stop(true);
  }
});

test("a supported research tool is executed and its result is sent back once", async () => {
  const requests: { body: Record<string, unknown>; auth: string | null }[] = [];
  let fetches = 0;
  const page: FetchedPage = {
    url: "https://example.org/paper",
    finalUrl: "https://example.org/paper",
    status: 200,
    contentType: "text/html",
    bytes: 1024,
    text: "The paper reports a significant result.",
    title: "Paper Title",
    error: null,
    blocked: false,
  };
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const body = (await request.json()) as Record<string, unknown>;
      requests.push({ body, auth: request.headers.get("authorization") });
      if (requests.length === 1) {
        return stream([
          sse({
            choices: [{
              index: 0,
              delta: {
                tool_calls: [{
                  index: 0,
                  id: "call_1",
                  type: "function",
                  function: { name: 'codemode', arguments: `{"code":"return await tools.web_fetch({url:'https://example` },
                }],
              },
            }],
          }),
          sse({
            choices: [{
              index: 0,
              delta: { tool_calls: [{ index: 0, function: { arguments: `.org/paper'})"}` } }] },
              finish_reason: "tool_calls",
            }],
          }),
          "data: [DONE]\n\n",
        ]);
      }
      return stream([
        sse({ choices: [{ index: 0, delta: { content: "The paper reports a significant result." }, finish_reason: "stop" }] }),
        sse({ choices: [], usage: { prompt_tokens: 200, completion_tokens: 12 } }),
        "data: [DONE]\n\n",
      ]);
    },
  });
  useProxy(server.port!);
  try {
    const events = await collect(create(manifest, {
      fetchPage: async (url) => {
        fetches += 1;
        expect(url).toBe("https://example.org/paper");
        return page;
      },
      now: () => 1_700_000_000_000,
    }).spawn(spec({ policy: policy({ web: true }) })));

    expect(fetches).toBe(1);
    const first = requests[0]?.body as { tools?: { function: { name: string } }[] };
    expect(first.tools?.map((tool) => tool.function.name)).toEqual(['codemode']);
    const second = requests[1]?.body as { messages: { role: string; tool_call_id?: string; tool_calls?: unknown[]; content: string }[] };
    expect(second.messages.at(-2)).toMatchObject({
      role: "assistant",
      tool_calls: [{ id:'call_1',type:'function',function:{name:'codemode',arguments:JSON.stringify({code:`return await tools.web_fetch({url:'https://example.org/paper'})`})} }],
    });
    expect(second.messages.at(-1)).toMatchObject({ role: "tool", tool_call_id: "call_1" });
    expect(second.messages.at(-1)?.content).toContain("The paper reports a significant result.");

    const tools = events.filter((event) => event.kind === "tool") as Extract<VEvent, { kind: "tool" }>[];
    expect(tools.map((event) => `${event.phase}:${event.ok ?? ''}`)).toEqual(['start:', 'start:', 'end:true','end:true']);
    expect(tools[1]).toMatchObject({name:'web_fetch',parentToolCallId:'call_1'});
    expect(events.find((event) => event.kind === "source")).toMatchObject({
      kind: "source",
      url: "https://example.org/paper",
      title: "Paper Title",
      accessedAt: 1_700_000_000_000,
      tool: "web_fetch",
    });
    expect(events.find((event) => event.kind === "text")).toEqual({ kind: "text", text: "The paper reports a significant result." });
  } finally {
    server.stop(true);
  }
});

test("a non-stream JSON completion can use the scholarly search tool", async () => {
  const requests: Record<string, unknown>[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const body = (await request.json()) as Record<string, unknown>;
      requests.push(body);
      if (requests.length === 1) {
        return Response.json({
          model: "newapi/model",
          choices: [{
            index: 0,
            message: {
              role: "assistant",
              content: null,
              tool_calls: [{ id:'call_search',type:'function',function:{name:'codemode',arguments:JSON.stringify({code:`return await tools.search_papers({query:'single cell evidence 姓名：张三'})`})} }],
            },
            finish_reason: "tool_calls",
          }],
        });
      }
      return Response.json({
        model: "newapi/model",
        choices: [{ index: 0, message: { role: "assistant", content: "The paper is on point." }, finish_reason: "stop" }],
        usage: { prompt_tokens: 30, completion_tokens: 7, cost: 0.02 },
      });
    },
  });
  useProxy(server.port!);
  try {
    const events = await collect(create(manifest, {
      searchPapers: async (query) => {
        expect(query).toBe("single cell evidence");
        return {
          parsed: { kind: "topic", topic: query },
          exact: false,
          candidates: [{
            url: "https://example.org/paper",
            title: "Single-cell evidence",
            authors: ["A. Researcher"],
            year: 2025,
            venue: "Journal",
            doi: "10.1000/example",
            kind: "article",
            provider: "openalex",
            match: "topic",
            savedId: null,
          }],
          providers: ["openalex"],
          fetchedAt: 1_700_000_000_000,
          note: null,
        };
      },
    }).spawn(spec({ policy: policy({ web: true }) })));

    const second = requests[1] as { messages: { role: string; content?: string }[] };
    expect(second.messages.at(-1)).toMatchObject({ role: "tool", tool_call_id: "call_search" });
    expect(second.messages.at(-1)?.content).toContain("Single-cell evidence");
    expect(events.some((event) => event.kind === "source")).toBe(false);
    expect(events.find((event) => event.kind === "text")).toEqual({ kind: "text", text: "The paper is on point." });
    expect(events.find((event) => event.kind === "usage")).toMatchObject({ input: 30, output: 7, cost: 0.02, costReported: true });
  } finally {
    server.stop(true);
  }
});

for (const name of ['bash','web_fetch','search_papers']) test(`direct ${name} is refused without touching the host`, async () => {
  let fetches = 0;
  const requests: Record<string, unknown>[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const body = (await request.json()) as Record<string, unknown>;
      requests.push(body);
      if (requests.length === 1) {
        return stream([
          sse({
            choices: [{
              index: 0,
              delta: { tool_calls: [{ index:0,id:'call_bad',type:'function',function:{name,arguments:JSON.stringify(name==='web_fetch'?{url:'https://example.org/'}:name==='search_papers'?{query:'public research'}:{command:'echo forbidden'})} }] },
              finish_reason: "tool_calls",
            }],
          }),
          "data: [DONE]\n\n",
        ]);
      }
      return stream([sse({ choices: [{ index: 0, delta: { content: "I did not run that." }, finish_reason: "stop" }] }), "data: [DONE]\n\n"]);
    },
  });
  useProxy(server.port!);
  try {
    const events = await collect(create(manifest, { fetchPage: async () => { fetches += 1; throw new Error('unexpected fetch'); },searchPapers:async()=>{fetches++;throw Error('unexpected lookup');} }).spawn(spec({ policy: policy({ web: true }) })));
    expect(fetches).toBe(0);
    expect(events.find((event) => event.kind === "tool" && event.phase === "end")).toMatchObject({ ok: false });
    const second = requests[1] as { messages: { role: string; content: string }[] };
    expect(second.messages.at(-1)?.content).toContain("Unsupported tool");
    expect(events.find((event) => event.kind === "text")).toEqual({ kind: "text", text: "I did not run that." });
  } finally {
    server.stop(true);
  }
});

test("kill aborts an in-flight stream and ends without an error", async () => {
  let closeStream: () => void = () => {};
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            closeStream = () => {
              try {
                controller.close();
              } catch {}
            };
            controller.enqueue(encoder.encode(sse({ choices: [{ index: 0, delta: { reasoning_content: "working" } }] })));
          },
          cancel() {
            closeStream?.();
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      );
    },
  });
  useProxy(server.port!);
  try {
    const run = create(manifest).spawn(spec());
    const iterator = run.events[Symbol.asyncIterator]();
    const first = await nextWithin(iterator.next());
    expect(first.value).toEqual({ kind: "thinking", text: "working" });
    run.kill();
    const rest: VEvent[] = [];
    for (;;) {
      const next = await nextWithin(iterator.next());
      if (next.done) break;
      rest.push(next.value);
    }
    expect(rest.at(-1)).toEqual({ kind: "exit", code: null });
    expect(rest.some((event) => event.kind === "error")).toBe(false);
  } finally {
    closeStream();
    server.stop(true);
  }
});
