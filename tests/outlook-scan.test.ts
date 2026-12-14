import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resetScanLinks } from "../src/link-session";
import { mailboxView, setMailboxInstalled, startOutlookScan } from "../src/mailbox";
import { mailPost } from "../src/mailbox-http";
import { outlookConfigResolved, savedOutlookClientId, saveOutlookClientId } from "../src/outlook";

let dir = "";
const realFetch = globalThis.fetch;
const previous = {
  mail: process.env.VICBOT_MAIL_DIR,
  outlook: process.env.VICBOT_OUTLOOK_DIR,
  login: process.env.VICBOT_OUTLOOK_LOGIN,
  tokens: process.env.VICBOT_OUTLOOK_TOKEN_FILE,
  clientId: process.env.VICBOT_OUTLOOK_CLIENT_ID,
};
const CLIENT_ID = "11111111-2222-3333-4444-555555555555";

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "vicbot-outlook-scan-"));
  process.env.VICBOT_MAIL_DIR = join(dir, "mail");
  process.env.VICBOT_OUTLOOK_DIR = join(dir, "outlook");
  process.env.VICBOT_OUTLOOK_LOGIN = "https://login.test";
  // The token file is kept in the sandbox too: a test must never touch the host's real session.
  process.env.VICBOT_OUTLOOK_TOKEN_FILE = join(dir, "outlook.json");
  delete process.env.VICBOT_OUTLOOK_CLIENT_ID;
  setMailboxInstalled(true);
  resetScanLinks();
});

afterEach(() => {
  globalThis.fetch = realFetch;
  for (const [key, value] of [
    ["VICBOT_MAIL_DIR", previous.mail],
    ["VICBOT_OUTLOOK_DIR", previous.outlook],
    ["VICBOT_OUTLOOK_LOGIN", previous.login],
    ["VICBOT_OUTLOOK_TOKEN_FILE", previous.tokens],
    ["VICBOT_OUTLOOK_CLIENT_ID", previous.clientId],
  ] as const) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(dir, { recursive: true, force: true });
});

const deviceCodeStub = () => {
  const calls: { url: string; body: string }[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    // The device-code request is a form body; fetch may hand it over as a string or as URLSearchParams.
    const body = typeof init?.body === "string" ? init.body : init?.body instanceof URLSearchParams ? init.body.toString() : "";
    calls.push({ url, body });
    if (url.endsWith("/devicecode")) {
      return Response.json({
        device_code: "device-1",
        user_code: "ABCD-1234",
        verification_uri: "https://microsoft.com/devicelogin",
        expires_in: 1,
        interval: 1,
        message: "Open the page and enter the code.",
      });
    }
    // The login keeps polling in the background; this test only cares about the offer it returned.
    return Response.json({ error: "authorization_pending", error_description: "authorization_pending" }, { status: 400 });
  }) as typeof fetch;
  return calls;
};

test("an Outlook scan without an app id says what is missing instead of failing later", async () => {
  expect(outlookConfigResolved()).toBeNull();
  expect(mailboxView().outlookReady).toBe(false);
  await expect(startOutlookScan()).rejects.toThrow(/Azure app client id/);
});

test("an app id saved from the page is what the flow uses, and the environment still wins", () => {
  expect(saveOutlookClientId(CLIENT_ID)).toBe(CLIENT_ID);
  expect(existsSync(join(dir, "outlook", "client.json"))).toBe(true);
  expect(savedOutlookClientId()).toBe(CLIENT_ID);
  expect(outlookConfigResolved()?.clientId).toBe(CLIENT_ID);

  // An operator who set the variable meant it; a saved copy must not shadow a deployment's value.
  process.env.VICBOT_OUTLOOK_CLIENT_ID = "env-client-id";
  expect(outlookConfigResolved()?.clientId).toBe("env-client-id");
  delete process.env.VICBOT_OUTLOOK_CLIENT_ID;
  expect(outlookConfigResolved()?.clientId).toBe(CLIENT_ID);

  // An empty string clears it, so the page can undo a mistake instead of only overwriting it.
  saveOutlookClientId("");
  expect(outlookConfigResolved()).toBeNull();
});

test("a malformed app id is refused before anything is written", () => {
  expect(() => saveOutlookClientId("not a client id")).toThrow(/Azure application \(client\) id/);
  expect(savedOutlookClientId()).toBe("");
});

test("the panel action saves the id and the view reports Outlook ready", async () => {
  const view = (await mailPost({ type: "outlook-client", clientId: CLIENT_ID }, { device: "test", scope: "full" })) as { outlookReady: boolean };
  expect(view.outlookReady).toBe(true);
  expect(savedOutlookClientId()).toBe(CLIENT_ID);
});

test("with an app id the scan returns a real device code, and its QR is the sign-in page", async () => {
  const calls = deviceCodeStub();
  saveOutlookClientId(CLIENT_ID);
  const offer = await startOutlookScan();
  expect(offer.provider).toBe("outlook");
  expect(offer.url).toBe("https://microsoft.com/devicelogin");
  // No callback exists in a device-code flow, so the short code has to be on screen.
  expect(offer.code).toBe("ABCD-1234");
  expect(offer.qr.startsWith("data:image/png;base64,")).toBe(true);
  expect(offer.expiresAt).toBeGreaterThan(Date.now());

  const request = calls.find((call) => call.url.endsWith("/devicecode"))!;
  expect(request.url).toBe("https://login.test/common/oauth2/v2.0/devicecode");
  const body = new URLSearchParams(request.body);
  expect(body.get("client_id")).toBe(CLIENT_ID);
  expect(body.get("scope")).toContain("Mail.ReadWrite");
});
