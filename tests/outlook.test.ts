import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  OutlookError,
  archiveOutlookMail,
  createOutlookEvent,
  listOutlookCalendar,
  listOutlookMail,
  listOutlookMailFolders,
  loadOutlookTokens,
  loginOutlook,
  moveOutlookMail,
  outlookConfig,
  readOutlookMail,
  saveOutlookTokens,
  searchOutlookMail,
  sendOutlookMail,
  setOutlookMailRead,
  type OutlookConfig,
  type OutlookTokens,
} from "../src/outlook";

const NOW = 1_765_000_000_000;

function cfg(): OutlookConfig {
  const dir = mkdtempSync(join(tmpdir(), "vicbot-outlook-"));
  return {
    clientId: "00000000-0000-0000-0000-000000000000",
    tenant: "common",
    scopes: ["offline_access", "User.Read", "Mail.ReadWrite", "Mail.Send", "Calendars.ReadWrite"],
    loginBase: "https://login.example.test",
    graphBase: "https://graph.example.test/v1.0",
    tokenFile: join(dir, "outlook.json"),
  };
}

function tokens(over: Partial<OutlookTokens> = {}): OutlookTokens {
  return {
    accessToken: "access-token-value",
    refreshToken: "refresh-token-value",
    expiresAt: NOW + 3_600_000,
    scope: "Mail.ReadWrite Mail.Send",
    tokenType: "Bearer",
    ...over,
  };
}

test("Outlook config is off without a client id and reads its tenant and token path", () => {
  expect(outlookConfig({})).toBeNull();
  const c = outlookConfig({
    VICBOT_OUTLOOK_CLIENT_ID: "client-id",
    VICBOT_OUTLOOK_TENANT: "contoso.example",
    VICBOT_OUTLOOK_TOKEN_FILE: "/tmp/outlook-test.json",
  })!;
  expect(c.tenant).toBe("contoso.example");
  expect(c.tokenFile).toBe("/tmp/outlook-test.json");
  expect(c.scopes).toContain("Mail.Send");
  expect(outlookConfig({ VICBOT_OUTLOOK_CLIENT_ID: "bad id" })).toBeNull();
});

test("tokens are written with owner-only permissions and loaded back", () => {
  const c = cfg();
  const t = tokens();
  saveOutlookTokens(c, t);
  expect(loadOutlookTokens(c)).toEqual(t);
  expect(statSync(c.tokenFile).mode & 0o777).toBe(0o600);
  writeFileSync(c.tokenFile, "{}");
  expect(() => loadOutlookTokens(c)).toThrow("malformed");
});

test("device-code login polls through pending, saves tokens and reports the code once", async () => {
  const c = cfg();
  const calls: string[] = [];
  let polls = 0;
  const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push(url);
    if (url.endsWith("/devicecode")) {
      return Response.json({
        device_code: "device-code",
        user_code: "ABCD-EFGH",
        verification_uri: "https://microsoft.example/device",
        expires_in: 900,
        interval: 1,
        message: "Open the page and enter the code.",
      });
    }
    polls += 1;
    expect(String(init?.body)).toContain("grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Adevice_code");
    if (polls === 1) return Response.json({ error: "authorization_pending", error_description: "waiting" }, { status: 400 });
    return Response.json({ access_token: "new-access", refresh_token: "new-refresh", expires_in: 3600, token_type: "Bearer", scope: "Mail.Read" });
  }) as unknown as typeof fetch;
  let shown = 0;
  const saved = await loginOutlook(
    c,
    (code) => {
      shown += 1;
      expect(code.userCode).toBe("ABCD-EFGH");
    },
    { fetch: fakeFetch, now: () => NOW, sleep: async () => {} },
  );
  expect(shown).toBe(1);
  expect(saved.accessToken).toBe("new-access");
  expect(saved.refreshToken).toBe("new-refresh");
  expect(saved.expiresAt).toBe(NOW + 3600 * 1000 - 60_000);
  expect(calls.filter((url) => url.endsWith("/token"))).toHaveLength(2);
});

test("inbox listing sends the Graph filter and selects a bounded page", async () => {
  const c = cfg();
  saveOutlookTokens(c, tokens());
  let seen = "";
  const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    seen = String(input);
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer access-token-value");
    return Response.json({
      value: [
        {
          id: "m1",
          subject: "Hello",
          from: { emailAddress: { name: "Ada", address: "ada@example.com" } },
          toRecipients: [{ emailAddress: { address: "me@example.com" } }],
          receivedDateTime: "2026-12-01T09:00:00Z",
          isRead: false,
          hasAttachments: true,
          bodyPreview: "A short preview",
          webLink: "https://outlook.example/m1",
        },
      ],
    });
  }) as unknown as typeof fetch;
  const rows = await listOutlookMail(c, { unread: true, limit: 9 }, { fetch: fakeFetch, now: () => NOW });
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ subject: "Hello", from: "Ada <ada@example.com>", isRead: false, hasAttachments: true });
  const url = new URL(seen);
  expect(url.pathname).toBe("/v1.0/me/mailFolders/inbox/messages");
  expect(url.searchParams.get("$filter")).toBe("isRead eq false");
  expect(url.searchParams.get("$top")).toBe("9");
});

test("folder listing and mailbox search use explicit bounded Graph paths", async () => {
  const c = cfg();
  saveOutlookTokens(c, tokens());
  const calls: URL[] = [];
  const fakeFetch = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    calls.push(url);
    if (url.pathname.endsWith("/childFolders")) {
      return Response.json({
        value: [
          {
            id: "archive-id",
            displayName: "Archive",
            parentFolderId: "inbox",
            wellKnownName: "archive",
            childFolderCount: 2,
            totalItemCount: 42,
            unreadItemCount: 3,
          },
        ],
      });
    }
    if (url.searchParams.has("$search")) {
      return Response.json({
        value: [
          {
            id: "m1",
            subject: "Quarterly contract",
            from: { emailAddress: { address: "ada@example.com" } },
            toRecipients: [],
            receivedDateTime: "2026-12-01T09:00:00Z",
            isRead: true,
            hasAttachments: false,
            bodyPreview: "Attached for review",
          },
        ],
      });
    }
    return Response.json({ value: [] });
  }) as unknown as typeof fetch;

  await listOutlookMail(c, { folder: "archive", limit: 3 }, { fetch: fakeFetch, now: () => NOW });
  expect(calls[0]!.pathname).toBe("/v1.0/me/mailFolders/archive/messages");
  expect(calls[0]!.searchParams.get("$orderby")).toBe("receivedDateTime desc");

  const inFolder = await searchOutlookMail(c, { query: 'contract "Q4"', folder: "archive", limit: 7 }, { fetch: fakeFetch, now: () => NOW });
  expect(inFolder).toHaveLength(1);
  expect(inFolder[0]).toMatchObject({ id: "m1", subject: "Quarterly contract", isRead: true });
  expect(calls[1]!.pathname).toBe("/v1.0/me/mailFolders/archive/messages");
  expect(calls[1]!.searchParams.get("$search")).toBe('"contract \\"Q4\\""');
  expect(calls[1]!.searchParams.get("$top")).toBe("7");
  expect(calls[1]!.searchParams.has("$orderby")).toBe(false);

  await searchOutlookMail(c, { query: "from:ada", limit: 4 }, { fetch: fakeFetch, now: () => NOW });
  expect(calls[2]!.pathname).toBe("/v1.0/me/messages");

  const folders = await listOutlookMailFolders(c, { under: "inbox" }, { fetch: fakeFetch, now: () => NOW });
  expect(folders).toEqual([
    {
      id: "archive-id",
      displayName: "Archive",
      parentFolderId: "inbox",
      wellKnownName: "archive",
      childFolderCount: 2,
      totalItemCount: 42,
      unreadItemCount: 3,
    },
  ]);
  expect(calls[3]!.pathname).toBe("/v1.0/me/mailFolders/inbox/childFolders");
  expect(calls[3]!.searchParams.get("$top")).toBe("100");
});

test("reading mail converts HTML to bounded text and rejects an invalid id before a request", async () => {
  const c = cfg();
  saveOutlookTokens(c, tokens());
  const fakeFetch = (async () =>
    Response.json({
      id: "m1",
      subject: "HTML",
      from: { emailAddress: { address: "ada@example.com" } },
      toRecipients: [],
      ccRecipients: [],
      isRead: true,
      hasAttachments: false,
      body: { contentType: "html", content: "<style>x</style><p>Hello&nbsp;there</p><script>bad()</script><p>Bye</p>" },
    })) as unknown as typeof fetch;
  const detail = await readOutlookMail(c, "m1", { fetch: fakeFetch, now: () => NOW });
  expect(detail.body).toContain("Hello there");
  expect(detail.body).toContain("Bye");
  expect(detail.body).not.toContain("bad()");
  await expect(readOutlookMail(c, "../bad", { fetch: fakeFetch, now: () => NOW })).rejects.toBeInstanceOf(OutlookError);
});

test("explicit mail changes patch read state and move or archive each bounded id", async () => {
  const c = cfg();
  saveOutlookTokens(c, tokens());
  const writes: { method: string; path: string; body: Record<string, unknown> }[] = [];
  const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    writes.push({ method: init?.method ?? "GET", path: url.pathname, body });
    const id = url.pathname.split("/")[4] ?? "unknown";
    if (url.pathname.endsWith("/move")) {
      return Response.json({ id, parentFolderId: String(body.destinationId ?? "") });
    }
    return Response.json({ id, isRead: body.isRead });
  }) as unknown as typeof fetch;

  const marked = await setOutlookMailRead(c, ["m1", "m2", "m1"], true, { fetch: fakeFetch, now: () => NOW });
  expect(marked).toMatchObject({ action: "read", completed: 2, failed: 0 });
  expect(marked.results.map((row) => row.id)).toEqual(["m1", "m2"]);
  expect(writes[0]).toMatchObject({ method: "PATCH", path: "/v1.0/me/messages/m1", body: { isRead: true } });

  const archived = await archiveOutlookMail(c, ["m1"], { fetch: fakeFetch, now: () => NOW });
  expect(archived).toMatchObject({ action: "archive", completed: 1, failed: 0 });
  expect(writes[2]).toMatchObject({ method: "POST", path: "/v1.0/me/messages/m1/move", body: { destinationId: "archive" } });
  expect(archived.results[0]).toMatchObject({ id: "m1", ok: true, folderId: "archive" });

  const moved = await moveOutlookMail(c, ["m2"], "custom-folder", { fetch: fakeFetch, now: () => NOW });
  expect(moved).toMatchObject({ action: "move", completed: 1, failed: 0 });
  expect(writes[3]).toMatchObject({ method: "POST", path: "/v1.0/me/messages/m2/move", body: { destinationId: "custom-folder" } });
});

test("mail changes report partial failures and reject bad or oversized batches before writing", async () => {
  const c = cfg();
  saveOutlookTokens(c, tokens());
  let calls = 0;
  const fakeFetch = (async (input: RequestInfo | URL) => {
    calls += 1;
    const url = new URL(String(input));
    if (url.pathname.endsWith("/m2")) return Response.json({ error: { message: "protected message" } }, { status: 409 });
    return Response.json({ id: "m1", isRead: false });
  }) as unknown as typeof fetch;

  const batch = await setOutlookMailRead(c, ["m1", "m2"], false, { fetch: fakeFetch, now: () => NOW });
  expect(batch).toMatchObject({ action: "unread", completed: 1, failed: 1 });
  expect(batch.results[1]).toMatchObject({ id: "m2", ok: false });
  expect(batch.results[1]!.error).toContain("protected message");
  expect(calls).toBe(2);

  await expect(setOutlookMailRead(c, ["../bad"], true, { fetch: fakeFetch, now: () => NOW })).rejects.toThrow("invalid");
  await expect(moveOutlookMail(c, ["m1"], "../other", { fetch: fakeFetch, now: () => NOW })).rejects.toThrow("invalid");
  await expect(
    setOutlookMailRead(c, Array.from({ length: 26 }, (_, index) => `message-${index}`), true, { fetch: fakeFetch, now: () => NOW }),
  ).rejects.toThrow("at most 25");
  expect(calls).toBe(2);
});

test("sending mail uses text content and explicit recipients", async () => {
  const c = cfg();
  saveOutlookTokens(c, tokens());
  let body: Record<string, unknown> | null = null;
  const fakeFetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    return new Response(null, { status: 202 });
  }) as unknown as typeof fetch;
  const result = await sendOutlookMail(
    c,
    { to: ["ada@example.com"], cc: ["me@example.com"], subject: "Hello", body: "Line one\nLine two" },
    { fetch: fakeFetch, now: () => NOW },
  );
  expect(result.sent).toBe(true);
  expect(body).toMatchObject({
    message: {
      subject: "Hello",
      body: { contentType: "Text", content: "Line one\nLine two" },
      toRecipients: [{ emailAddress: { address: "ada@example.com" } }],
    },
    saveToSentItems: true,
  });
  await expect(sendOutlookMail(c, { to: ["not-an-email"], subject: "x", body: "x" }, { fetch: fakeFetch, now: () => NOW })).rejects.toThrow("invalid");
});

test("an expiring access token refreshes once and is saved", async () => {
  const c = cfg();
  saveOutlookTokens(c, tokens({ expiresAt: NOW - 1 }));
  let tokenCalls = 0;
  let graphAuthorization = "";
  const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes("/oauth2/v2.0/token")) {
      tokenCalls += 1;
      return Response.json({ access_token: "fresh-access", refresh_token: "fresh-refresh", expires_in: 3600 });
    }
    graphAuthorization = new Headers(init?.headers).get("authorization") ?? "";
    return Response.json({ value: [] });
  }) as unknown as typeof fetch;
  const rows = await listOutlookMail(c, {}, { fetch: fakeFetch, now: () => NOW });
  expect(rows).toEqual([]);
  expect(tokenCalls).toBe(1);
  expect(graphAuthorization).toBe("Bearer fresh-access");
  const stored = JSON.parse(readFileSync(c.tokenFile, "utf8")) as OutlookTokens;
  expect(stored.accessToken).toBe("fresh-access");
  expect(stored.refreshToken).toBe("fresh-refresh");
});

test("calendar listing and creation use UTC event times and required attendee types", async () => {
  const c = cfg();
  saveOutlookTokens(c, tokens());
  let createBody: Record<string, unknown> | null = null;
  let listUrl = "";
  const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (init?.method === "POST") {
      createBody = JSON.parse(String(init.body)) as Record<string, unknown>;
      return Response.json({
        id: "e1",
        subject: "Review",
        start: { dateTime: "2026-12-03T01:00:00.0000000", timeZone: "UTC" },
        end: { dateTime: "2026-12-03T02:00:00.0000000", timeZone: "UTC" },
        attendees: [],
      });
    }
    listUrl = url;
    return Response.json({ value: [] });
  }) as unknown as typeof fetch;
  await listOutlookCalendar(c, { from: "2026-12-01T00:00:00Z", to: "2026-12-08T00:00:00Z" }, { fetch: fakeFetch, now: () => NOW });
  expect(new URL(listUrl).searchParams.get("startDateTime")).toBe("2026-12-01T00:00:00.000Z");
  const event = await createOutlookEvent(
    c,
    { subject: "Review", start: "2026-12-03T09:00:00+08:00", end: "2026-12-03T10:00:00+08:00", attendees: ["ada@example.com"] },
    { fetch: fakeFetch, now: () => NOW },
  );
  expect(event.id).toBe("e1");
  expect(createBody).toMatchObject({
    subject: "Review",
    start: { dateTime: "2026-12-03T01:00:00", timeZone: "UTC" },
    end: { dateTime: "2026-12-03T02:00:00", timeZone: "UTC" },
    attendees: [{ emailAddress: { address: "ada@example.com" }, type: "required" }],
  });
  await expect(
    createOutlookEvent(c, { subject: "Ambiguous", start: "2026-12-03T09:00:00", end: "2026-12-03T10:00:00+08:00" }, { fetch: fakeFetch, now: () => NOW }),
  ).rejects.toThrow("offset");
});
