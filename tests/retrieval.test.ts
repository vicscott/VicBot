import { networkInterfaces } from 'node:os';
import { beforeEach, expect, test } from "bun:test";
import { createTask } from "../src/engine/create";
import { validateContract } from "../src/engine/contract";
import { editContract } from "../src/engine/tasks";
import { runDeterministic } from "../src/engine/verify";
import { assertPublicUrl, fetchPage, htmlToText, privateAddress, retrievalCheck, termOverlap, type FetchedPage } from "../src/retrieval";
import { db, Store, useStore } from "../src/store";
import type { Task } from "../src/types";

beforeEach(() => {
  useStore(new Store(":memory:"));
});

function task(result: string): Task {
  const t = createTask({ goal: "Check the policy", route: "explore", effort: "standard" });
  return db().patchTask(t.id, { result })!;
}

const page = (url: string, text: string, status = 200): FetchedPage => ({
  url,
  finalUrl: url,
  status,
  contentType: "text/html",
  bytes: text.length,
  text: status >= 200 && status < 300 ? text : null,
  error: status >= 200 && status < 300 ? null : `HTTP ${status}`,
  blocked: false,
});

const policy = "The policy took effect in 2024 ([Official record](https://example.com/policy)).";
const review = "A review disagrees about the month ([Review](https://example.com/review)).";

test("retrieval checks reachability, not entailment; term overlap is advisory", async () => {
  const t = task(`${policy} ${review}`);
  const good = async (url: string) =>
    page(url, url.endsWith("policy") ? "The policy took effect in January 2024. Official record." : "A review disagrees about the month.");
  const pass = await runDeterministic(t, { id: "fetch", kind: "retrieval", minCoverage: 0.8 }, { fetchPage: good });
  expect(pass).toMatchObject({ ok: true });
  expect(pass!.detail).toContain("2/2 cited page(s)");
  expect(pass!.detail).toContain("not entailment");
  expect(pass!.detail).toContain("lexical overlap");

  const mixed = async (url: string) => (url.endsWith("policy") ? page(url, "Policy 2024.") : page(url, "", 404));
  const half = await runDeterministic(t, { id: "fetch", kind: "retrieval", minCoverage: 0.5 }, { fetchPage: mixed });
  expect(half).toMatchObject({ ok: true });
  expect(half!.detail).toContain("1/2");
  const strict = await runDeterministic(t, { id: "fetch", kind: "retrieval", minCoverage: 0.8 }, { fetchPage: mixed });
  expect(strict).toMatchObject({ ok: false });
  expect(strict!.detail).toContain("HTTP 404");

  const unrelated = async (url: string) => page(url, "A page about something else entirely.");
  const lexical = await runDeterministic(t, { id: "fetch", kind: "retrieval", minCoverage: 0.8 }, { fetchPage: unrelated });
  expect(lexical).toMatchObject({ ok: true });
  expect(lexical!.detail).toContain("lexical overlap with the claim was low");
});

test("retrieval resolves answer-defined markers and fails closed without cited URLs", async () => {
  const marked = task("The policy took effect in 2024 [1].\n\n## Sources\n[1] https://example.com/marked");
  let seen: string[] = [];
  const r = await retrievalCheck(marked, { id: "fetch", kind: "retrieval", minCoverage: 1, maxPages: 8 }, async (url) => {
    seen.push(url);
    return page(url, "The policy took effect in 2024.");
  });
  expect(seen).toEqual(["https://example.com/marked"]);
  expect(r.ok).toBe(true);

  const bare = task("No links here at all.");
  const empty = await runDeterministic(bare, { id: "fetch", kind: "retrieval", minCoverage: 0.8 });
  expect(empty).toMatchObject({ ok: false });
  expect(empty!.detail).toContain("nothing to retrieve");
});

test("URL policy blocks private, loopback, link-local, metadata and non-standard ports", async () => {
  for (const url of ["http://127.0.0.1/", "http://10.1.2.3/", "http://172.16.0.1/", "http://192.168.1.1/", "http://169.254.169.254/latest", "http://100.64.0.1/", "http://192.0.0.192/", "http://127.0.01/", "http://localhost/", "http://[fd7a:115c:a1e0::1]/", "http://printer.local/", "http://[::1]/", "http://[fe80::1]/"]) {
    await expect(assertPublicUrl(url)).rejects.toThrow("blocked");
  }
  await expect(assertPublicUrl("https://public.example:8443/")).rejects.toThrow("port");
  await expect(assertPublicUrl("https://user:hunter2@public.example/")).rejects.toThrow("credentials");
  await expect(assertPublicUrl("https://public.example/", async () => [{ address: "10.0.0.9" }])).rejects.toThrow("private");
  expect(privateAddress("1.1.1.1")).toBe(false);
  expect(privateAddress("192.0.0.192")).toBe(true);
  for (const ip of ['192.0.2.1', '198.51.100.1', '203.0.113.10', '198.18.1.134', '198.19.255.254', '2001:db8::123']) {
    expect(privateAddress(ip)).toBe(false);
    expect((await assertPublicUrl('https://example.org/', async () => [{ address: ip }])).hostname).toBe('example.org');
  }
  expect(privateAddress("::ffff:7f00:1")).toBe(true);
  expect(privateAddress("::ffff:0:7f00:1")).toBe(true);
  expect(privateAddress("::127.0.0.1")).toBe(true);
  expect(privateAddress("64:ff9b::127.0.0.1")).toBe(true);
  expect(privateAddress("64:ff9b:1::8.8.8.8")).toBe(true);
  expect(privateAddress("2002:7f00:1::")).toBe(true);
  expect(privateAddress("ff02::1")).toBe(true);
  expect(privateAddress("::ffff:8.8.8.8")).toBe(false);
  expect(privateAddress("64:ff9b::8.8.8.8")).toBe(false);
  expect(privateAddress("2002:0808:0808::")).toBe(false);
});

test('local interfaces and operator-specified IPs are protected for literals, DNS and redirects', async () => {
  for (const entries of Object.values(networkInterfaces())) {
    for (const { address } of entries ?? []) expect(privateAddress(address)).toBe(true);
  }
  const previous = process.env.VICBOT_BLOCKED_IPS;
  try {
    process.env.VICBOT_BLOCKED_IPS = '198.18.1.134, 2001:db8::abcd';
    expect(privateAddress('::ffff:198.18.1.134')).toBe(true);
    expect(privateAddress('2001:0db8:0:0:0:0:0:abcd')).toBe(true);
    expect(privateAddress('198.18.1.135')).toBe(false);
    await expect(assertPublicUrl('https://198.18.1.134/', async () => [{address:'1.1.1.1'}])).rejects.toThrow('blocked');
    await expect(assertPublicUrl('https://example.org/', async () => [{address:'1.1.1.1'}, {address:'198.18.1.134'}])).rejects.toThrow('blocked');
    let calls = 0;
    const page = await fetchPage('https://example.org/', { lookup: async () => [{address:'1.1.1.1'}], request: async () => {
      calls++;
      return Response.redirect('https://198.18.1.134/');
    } });
    expect(calls).toBe(1);
    expect(page.blocked).toBe(true);
  } finally {
    if (previous === undefined) delete process.env.VICBOT_BLOCKED_IPS;
    else process.env.VICBOT_BLOCKED_IPS = previous;
  }
});

test("fetch guards redirects, timeouts, content types and size", async () => {
  const publicLookup = async () => [{ address: "1.1.1.1" }];
  const redirect = await fetchPage("https://public.example/start", {
    lookup: publicLookup,
    request: async () => new Response(null, { status: 302, headers: { location: "http://127.0.0.1/secret" } }),
  });
  expect(redirect.blocked).toBe(true);
  expect(redirect.error).toContain("blocked");

  const timed = await fetchPage("https://public.example/slow", {
    lookup: publicLookup,
    timeoutMs: 25,
    request: (_url, init) =>
      new Promise<Response>((_, reject) => {
        init.signal?.addEventListener("abort", () => reject(new Error("aborted")));
      }),
  });
  expect(timed.error).toContain("timed out");

  const binary = await fetchPage("https://public.example/paper.pdf", {
    lookup: publicLookup,
    request: async () => new Response("%PDF-1.7", { status: 200, headers: { "content-type": "application/pdf" } }),
  });
  expect(binary).toMatchObject({ status: 200, text: null, error: null });
  expect(binary.blocked).toBe(false);

  const big = await fetchPage("https://public.example/large", {
    lookup: publicLookup,
    maxBytes: 32,
    request: async () => new Response("x".repeat(500), { status: 200, headers: { "content-type": "text/plain" } }),
  });
  expect(big.status).toBe(200);
  expect(big.bytes).toBe(32);
  expect(big.text).toHaveLength(32);
});

test("HTML extraction and term overlap are deterministic", () => {
  expect(htmlToText("<h1>Policy</h1><script>bad()</script><style>x{}</style><p>Cohort &amp; data &#8212; ok</p>")).toBe("Policy Cohort & data — ok");
  const overlap = termOverlap("The policy took effect in 2024 ([Official record](https://example.com/p)).", "The policy took effect in 2024.");
  expect(overlap.total).toBeGreaterThan(2);
  expect(overlap.share).toBeGreaterThan(0.5);
  expect(termOverlap("neuroimaging", "neuroimaging").share).toBe(1);
  expect(termOverlap("The policy took effect in 2024.", "nothing related here").share).toBe(0);
});

test("retrieval contracts validate bounds and need a full-scope device", () => {
  const c = validateContract({ acceptance: [{ id: "fetch", kind: "retrieval" }] });
  expect(c.acceptance[0]).toEqual({ id: "fetch", kind: "retrieval", minCoverage: 0.8, maxPages: 8 });
  expect(() => validateContract({ acceptance: [{ id: "fetch", kind: "retrieval", maxPages: 13 }] })).toThrow("maxPages");
  expect(() => validateContract({ acceptance: [{ id: "fetch", kind: "retrieval", minCoverage: 1.2 }] })).toThrow("between 0 and 1");

  const t = createTask({ goal: "Check the policy", route: "explore", effort: "standard" });
  const raw = { acceptance: [{ id: "fetch", kind: "retrieval", minCoverage: 0.8 }], constraints: [], artifacts: [] };
  expect(() => editContract(t.id, raw, { device: "phone", scope: "standard" })).toThrow("full-scope");
  expect(editContract(t.id, raw, { device: "local", scope: "full" }).contract.acceptance[0]!.kind).toBe("retrieval");
});
