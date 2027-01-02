import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resetScanLinks } from "../src/link-session";
import { disconnectX, handleXCallback, saveXClient, setXInstalled, startXScan, xPost, xTimeline, xView } from "../src/x";

let dir = "";
const realFetch = globalThis.fetch;
const env = { ...process.env };

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "vicbot-x-"));
  process.env.VICBOT_X_DIR = dir;
  process.env.VICBOT_X_API = "https://x.test/2";
  process.env.VICBOT_X_TOKEN_URL = "https://x.test/oauth2/token";
  process.env.VICBOT_X_AUTHORIZE_URL = "https://x.test/i/oauth2/authorize";
  delete process.env.VICBOT_X_CLIENT_ID;
  delete process.env.VICBOT_X_CLIENT_SECRET;
  setXInstalled(true);
  resetScanLinks();
});

afterEach(() => {
  globalThis.fetch = realFetch;
  process.env = { ...env };
  rmSync(dir, { recursive: true, force: true });
});

const stub = (overrides: Record<string, () => Response> = {}) => {
  const calls: { url: string; body: unknown; headers: Record<string, string> }[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const body = typeof init?.body === "string" ? (init.body.startsWith("{") ? JSON.parse(init.body) : Object.fromEntries(new URLSearchParams(init.body))) : undefined;
    calls.push({ url, body, headers: (init?.headers ?? {}) as Record<string, string> });
    for (const [needle, make] of Object.entries(overrides)) if (url.includes(needle)) return make();
    if (url.includes("/oauth2/token")) return Response.json({ access_token: "at-1", refresh_token: "rt-1", expires_in: 7200 });
    if (url.includes("/users/me")) return Response.json({ data: { id: "u-9", username: "vicbot", name: "Vic" } });
    if (url.includes("/tweets") && init?.method === "POST") return Response.json({ data: { id: "t-1" } });
    if (url.includes("/tweets")) return Response.json({ data: [{ id: "p-1", text: "hello", created_at: "2026-01-01T00:00:00Z" }] });
    return Response.json({}, { status: 404 });
  }) as typeof fetch;
  return calls;
};

test("a client id is stored unsealed and validated, and the callback is shown", async () => {
  expect(await saveXClient({ clientId: "client-1234567" })).toEqual({ callbackUrl: "http://127.0.0.1:7420/v1/x/oauth/callback" });
  expect(xView().configured).toBe(true);
  await expect(saveXClient({ clientId: "no" })).rejects.toThrow(/client id/);
});

test("a scan carries PKCE and the registered callback, and the redirect stores the account", async () => {
  const calls = stub();
  await saveXClient({ clientId: "client-1234567" });
  const offer = await startXScan();
  const url = new URL(offer.url);
  expect(url.searchParams.get("code_challenge_method")).toBe("S256");
  expect(url.searchParams.get("code_challenge")).toMatch(/^[A-Za-z0-9_-]{43}$/);
  expect(url.searchParams.get("redirect_uri")).toBe("http://127.0.0.1:7420/v1/x/oauth/callback");
  expect(url.searchParams.get("scope")).toContain("tweet.write");

  const user = await handleXCallback("code-1", url.searchParams.get("state")!);
  expect(user).toEqual({ id: "u-9", username: "vicbot", name: "Vic" });
  expect(xView().connected).toBe(true);
  const token = calls.find((call) => call.url.includes("/oauth2/token"))!;
  expect(token.body).toMatchObject({ grant_type: "authorization_code", code: "code-1", client_id: "client-1234567" });
  expect(String((token.body as Record<string, string>).code_verifier).length).toBeGreaterThan(40);
});

test("a callback state that was never issued is refused", async () => {
  stub();
  await saveXClient({ clientId: "client-1234567" });
  await expect(handleXCallback("code", "forged-state")).rejects.toThrow(/expired/);
});

test("post images follow attachment order and exclude unrelated media", async () => {
  const { xReadPost } = await import("../src/x");
  const calls = stub({ "/tweets/1234567890123456789": () => Response.json({
    data: { id:"1234567890123456789", author_id:"u-9", text:"", attachments:{media_keys:["2","1"]} },
    includes: {users:[{id:"u-9",username:"vicbot"}], media:["1","2","3"].map(media_key => ({media_key,type:"photo",url:"https://pbs.twimg.com/media/" + media_key + ".jpg"}))}
  }) });
  await saveXClient({ clientId: "client-1234567" });
  const offer = await startXScan();
  await handleXCallback("code-1", new URL(offer.url).searchParams.get("state")!);
  const post = await xReadPost("1234567890123456789");
  expect(post.images).toEqual(["https://pbs.twimg.com/media/2.jpg", "https://pbs.twimg.com/media/1.jpg"]);
  expect(calls.at(-1)?.url).toContain("attachments.media_keys");
});

test("posting and reading use the authorized account", async () => {
  const calls = stub();
  await saveXClient({ clientId: "client-1234567" });
  const offer = await startXScan();
  await handleXCallback("code-1", new URL(offer.url).searchParams.get("state")!);

  const post = await xPost("  hello from VicBot  ");
  expect(post).toEqual({ id: "t-1", url: "https://x.com/vicbot/status/t-1" });
  const sent = calls.find((call) => call.url.endsWith("/tweets") && call.body);
  expect(sent!.body).toEqual({ text: "hello from VicBot" });

  const posts = await xTimeline(5);
  expect(posts[0]).toMatchObject({ id: "p-1", text: "hello", url: "https://x.com/vicbot/status/p-1" });
});

test("a token that cannot read the account says so instead of echoing Unauthorized", async () => {
  stub({ "/users/me": () => Response.json({ detail: "Unauthorized" }, { status: 401 }) });
  await saveXClient({ clientId: "client-1234567" });
  const offer = await startXScan();
  await expect(handleXCallback("code-1", new URL(offer.url).searchParams.get("state")!)).rejects.toThrow(/did not grant access/);
});

test('recent search uses the authorized account and keeps query terms inside the search parameter', async () => {
  const { xSearchRecent } = await import('../src/x');
  const calls = stub({ '/tweets/search/recent': () => Response.json({data:[{id:'1234567890123456789',author_id:'a',text:'visible'}],includes:{users:[{id:'a',username:'source'}]}}) });
  await saveXClient({clientId:'client-1234567'});
  const scan = await startXScan();
  await handleXCallback('code-1',new URL(scan.url).searchParams.get('state')!);
  const query='topic & discussion';
  expect((await xSearchRecent(query))[0]?.url).toBe('https://x.com/source/status/1234567890123456789');
  expect(new URL(calls.at(-1)!.url).searchParams.get('query')).toBe(query);
  expect(calls.at(-1)!.headers.authorization).toBe('Bearer at-1');
});

test("disconnecting forgets the account and keeps the client", async () => {
  stub();
  await saveXClient({ clientId: "client-1234567" });
  const offer = await startXScan();
  await handleXCallback("code-1", new URL(offer.url).searchParams.get("state")!);
  disconnectX();
  expect(xView()).toMatchObject({ configured: true, connected: false, user: null });
});
