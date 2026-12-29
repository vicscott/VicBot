import { beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import {
  createWecomKfImageSender,
  createWecomKfReplySender,
  createWecomKfSender,
  newWecomKfState,
  prepareWecomKfImage,
  resetWecomKfTokenCache,
  sendWecomKfReply,
  sniffWecomKfImageMime,
  WECOM_KF_IMAGE_MAX_BYTES,
  WecomKfMediaError,
  type WecomKfReplySender,
  type WecomKfTarget,
} from "../src/wecom-kf";
import type { WecomKfConfig } from "../src/wecom-kf-config";

setDefaultTimeout(15_000);

const PNG = Uint8Array.from(
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    "base64",
  ),
);
const JPEG = Uint8Array.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01,
  0x00, 0x01, 0x00, 0x00, 0xff, 0xd9,
]);
const WEBP = Uint8Array.from([
  0x52, 0x49, 0x46, 0x46, 0x10, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20,
]);
const TARGET: WecomKfTarget = { externalUserId: "wm_customer_001", openKfId: "wk_account_001" };

function cfg(over: Partial<WecomKfConfig> = {}): WecomKfConfig {
  return {
    corpId: "ww_test_corp",
    corpSecret: "kf_super_secret_value",
    token: "wecom_kf_token",
    aesKey: "a".repeat(43),
    publicHost: "kf.example.test",
    callbackHost: "127.0.0.1",
    callbackPort: 7422,
    path: "/wecom-kf",
    api: "http://wecom.test",
    users: new Set([TARGET.externalUserId]),
    openKfIds: new Set(),
    open: false,
    welcome: null,
    allowPublicBind: false,
    readArticles: false,
    readXhs: false,
    chat: true,
    ...over,
  };
}

interface Call {
  path: string;
  url: URL;
  init: RequestInit;
  body?: Record<string, unknown>;
}

interface MockRoutes {
  token?: () => Response | Promise<Response>;
  upload?: (init: RequestInit, url: URL) => Response | Promise<Response>;
  send?: (body: Record<string, unknown>, init: RequestInit, url: URL) => Response | Promise<Response>;
}

function mockWecom(routes: MockRoutes = {}) {
  const calls: Call[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const request = init ?? {};
    const call: Call = { path: url.pathname, url, init: request };
    calls.push(call);
    if (url.pathname.endsWith("/cgi-bin/gettoken")) {
      return (routes.token ?? (() => Response.json({ errcode: 0, access_token: "token-1", expires_in: 7200 })))();
    }
    if (url.pathname.endsWith("/cgi-bin/media/upload")) {
      if (!routes.upload) throw new Error("unexpected media/upload");
      return routes.upload(request, url);
    }
    if (url.pathname.endsWith("/cgi-bin/kf/send_msg")) {
      if (!routes.send) throw new Error("unexpected kf/send_msg");
      const body = JSON.parse(String(request.body)) as Record<string, unknown>;
      call.body = body;
      return routes.send(body, request, url);
    }
    throw new Error(`unexpected request ${url.pathname}`);
  }) as typeof fetch;
  return { fetch: fetchImpl, calls };
}

beforeEach(() => {
  resetWecomKfTokenCache();
});

test("image upload reuses the text sender's token and sends kf/send_msg image", async () => {
  const c = cfg();
  const mock = mockWecom({
    upload: async (init, url) => {
      expect(url.searchParams.get("type")).toBe("image");
      expect(url.searchParams.get("access_token")).toBe("token-1");
      expect(init.method).toBe("POST");
      expect(init.body).toBeInstanceOf(FormData);
      const file = (init.body as FormData).get("media");
      expect(file).toBeInstanceOf(Blob);
      expect((file as File).name).toBe("wecom-2.png");
      expect((file as Blob).type).toBe("image/png");
      expect((file as Blob).size).toBe(PNG.byteLength);
      expect(new Uint8Array(await (file as Blob).arrayBuffer())).toEqual(PNG);
      return Response.json({ errcode: 0, type: "image", media_id: "media-1" });
    },
    send: (body) => {
      if (body.msgtype === "image") {
        expect(body).toMatchObject({
          touser: TARGET.externalUserId,
          open_kfid: TARGET.openKfId,
          msgtype: "image",
          image: { media_id: "media-1" },
        });
        expect(body.msgid).toMatch(/^[0-9a-f]{32}$/);
      } else {
        expect(body.msgtype).toBe("text");
        expect(body.text).toEqual({ content: "先发文字" });
      }
      return Response.json({ errcode: 0 });
    },
  });
  const deps = { fetch: mock.fetch, now: () => 1_000_000 };

  expect(await createWecomKfSender(c, deps)(TARGET, "先发文字")).toBe(true);
  expect(await createWecomKfImageSender(c, deps)(TARGET, { bytes: PNG, mime: "image/png", ordinal: 2 })).toBe(true);

  expect(mock.calls.map((call) => call.path)).toEqual([
    "/cgi-bin/gettoken",
    "/cgi-bin/kf/send_msg",
    "/cgi-bin/media/upload",
    "/cgi-bin/kf/send_msg",
  ]);
});

test("JPEG/PNG sniffing and preparation keep the original bytes untouched", () => {
  expect(sniffWecomKfImageMime(PNG)).toBe("image/png");
  expect(sniffWecomKfImageMime(JPEG)).toBe("image/jpeg");
  expect(sniffWecomKfImageMime(WEBP)).toBe("image/webp");

  const source = Uint8Array.from(JPEG);
  const prepared = prepareWecomKfImage({ bytes: source, mime: "image/jpg", ordinal: 1 });
  expect(prepared.bytes).toBe(source);
  expect(prepared.mime).toBe("image/jpeg");
  expect(prepared.filename).toBe("wecom-1.jpg");
  expect(source).toEqual(JPEG);

  expect(() => prepareWecomKfImage({ bytes: WEBP, mime: "image/webp", ordinal: 1 })).toThrow(WecomKfMediaError);
  expect(() => prepareWecomKfImage({ bytes: PNG, mime: "image/jpeg", ordinal: 1 })).toThrow(WecomKfMediaError);
});

test("unsupported, oversize, empty and mislabelled images never reach the network", async () => {
  const c = cfg();
  const mock = mockWecom();
  const sender = createWecomKfImageSender(c, { fetch: mock.fetch, now: () => 1_000_000 });
  const webp = Uint8Array.from(WEBP);
  const before = Uint8Array.from(webp);

  expect(await sender(TARGET, { bytes: webp, mime: "image/webp", ordinal: 1 })).toBe(false);
  expect(webp).toEqual(before);
  expect(await sender(TARGET, { bytes: PNG, mime: "image/jpeg", ordinal: 2 })).toBe(false);
  expect(await sender(TARGET, { bytes: new Uint8Array(0), mime: "image/png", ordinal: 3 })).toBe(false);
  expect(await sender(TARGET, { bytes: PNG, mime: "image/png", ordinal: 0 })).toBe(false);

  const oversize = new Uint8Array(WECOM_KF_IMAGE_MAX_BYTES + 1);
  oversize.set(PNG.subarray(0, 8));
  expect(await sender(TARGET, { bytes: oversize, mime: "image/png", ordinal: 4 })).toBe(false);

  expect(mock.calls).toHaveLength(0);
});

test("after-upload authorization denial discards the image without kf/send_msg", async () => {
  const c = cfg();
  const mock = mockWecom({
    upload: () => Response.json({ errcode: 0, type: "image", media_id: "media-1" }),
  });
  const checked: string[] = [];
  const sender = createWecomKfImageSender(c, {
    fetch: mock.fetch,
    now: () => 1_000_000,
    beforeImageSend: async (target, image, mediaId) => {
      checked.push(`${target.externalUserId}:${image.ordinal}:${mediaId}`);
      return false;
    },
  });

  expect(await sender(TARGET, { bytes: PNG, mime: "image/png", ordinal: 1 })).toBe(false);
  expect(checked).toEqual([`${TARGET.externalUserId}:1:media-1`]);
  expect(mock.calls.map((call) => call.path)).toEqual(["/cgi-bin/gettoken", "/cgi-bin/media/upload"]);
});

test("token expiry during kf/send_msg retries once with the same msgid and a fresh token", async () => {
  const c = cfg();
  let token = 0;
  let uploads = 0;
  let sends = 0;
  const msgids: unknown[] = [];
  const tokens: string[] = [];
  const mock = mockWecom({
    token: () => Response.json({ errcode: 0, access_token: `token-${++token}`, expires_in: 7200 }),
    upload: () => {
      uploads += 1;
      return Response.json({ errcode: 0, type: "image", media_id: "media-1" });
    },
    send: (body, _init, url) => {
      sends += 1;
      msgids.push(body.msgid);
      tokens.push(url.searchParams.get("access_token") ?? "");
      return sends === 1
        ? Response.json({ errcode: 42001, errmsg: "access_token expired" })
        : Response.json({ errcode: 0 });
    },
  });

  expect(await createWecomKfImageSender(c, { fetch: mock.fetch, now: () => 1_000_000 })(TARGET, {
    bytes: PNG,
    mime: "image/png",
    ordinal: 1,
  })).toBe(true);

  expect(token).toBe(2);
  expect(uploads).toBe(1);
  expect(sends).toBe(2);
  expect(new Set(msgids).size).toBe(1);
  expect(tokens).toEqual(["token-1", "token-2"]);
});

test("token expiry during media/upload re-uploads once before sending", async () => {
  const c = cfg();
  let token = 0;
  let uploads = 0;
  let sends = 0;
  const tokens: string[] = [];
  const mock = mockWecom({
    token: () => Response.json({ errcode: 0, access_token: `token-${++token}`, expires_in: 7200 }),
    upload: (_init, url) => {
      uploads += 1;
      tokens.push(url.searchParams.get("access_token") ?? "");
      return uploads === 1
        ? Response.json({ errcode: 40014, errmsg: "invalid access_token" })
        : Response.json({ errcode: 0, type: "image", media_id: "media-2" });
    },
    send: (body) => {
      sends += 1;
      expect(body.image).toEqual({ media_id: "media-2" });
      return Response.json({ errcode: 0 });
    },
  });

  expect(await createWecomKfImageSender(c, { fetch: mock.fetch, now: () => 1_000_000 })(TARGET, {
    bytes: JPEG,
    mime: "image/jpeg",
    ordinal: 1,
  })).toBe(true);

  expect(token).toBe(2);
  expect(uploads).toBe(2);
  expect(sends).toBe(1);
  expect(tokens).toEqual(["token-1", "token-2"]);
});

test("ordered reply sends text, image, text in order and reports confirmed image ordinals", async () => {
  const c = cfg();
  const order: string[] = [];
  const mock = mockWecom({
    upload: (_init, url) => {
      order.push(`upload:${url.searchParams.get("type")}`);
      return Response.json({ errcode: 0, type: "image", media_id: "media-1" });
    },
    send: (body) => {
      order.push(body.msgtype === "image" ? `image:${String((body.image as { media_id: string }).media_id)}` : `text:${String((body.text as { content: string }).content)}`);
      return Response.json({ errcode: 0 });
    },
  });
  const text = async (_target: WecomKfTarget, value: string) => {
    order.push(`text:${value}`);
    return true;
  };
  const sender = createWecomKfReplySender(c, { fetch: mock.fetch, send: text, now: () => 1_000_000 });

  const result = await sender(TARGET, [
    { type: "text", text: "一" },
    { type: "image", ordinal: 2, bytes: PNG, mime: "image/png" },
    { type: "text", text: "二" },
  ]);

  expect(result).toEqual({ ok: true, sent: 3, imageOrdinals: [2], failure: null });
  expect(order).toEqual(["text:一", "upload:image", "image:media-1", "text:二"]);
});

test("reply preflight rejects an unsupported image before sending earlier text", async () => {
  const c = cfg();
  const order: string[] = [];
  const mock = mockWecom({
    upload: () => {
      order.push("upload");
      return Response.json({ errcode: 0, type: "image", media_id: "media-1" });
    },
    send: () => {
      order.push("send");
      return Response.json({ errcode: 0 });
    },
  });
  const sender = createWecomKfReplySender(c, {
    fetch: mock.fetch,
    send: async (_target: WecomKfTarget, text: string) => {
      order.push(`text:${text}`);
      return true;
    },
  });

  const result = await sender(TARGET, [
    { type: "text", text: "不应发送" },
    { type: "image", ordinal: 2, bytes: WEBP, mime: "image/webp" },
  ]);

  expect(result.ok).toBe(false);
  expect(result.sent).toBe(0);
  expect(result.imageOrdinals).toEqual([]);
  expect(result.failure).toMatchObject({ index: 1, ordinal: 2, code: "unsupported_type" });
  expect(order).toEqual([]);
  expect(mock.calls).toHaveLength(0);
});

test("reply stops at the first failed image and reports partial delivery", async () => {
  const c = cfg();
  const textSent: string[] = [];
  const mock = mockWecom({
    upload: () => Response.json({ errcode: 0, type: "image", media_id: "media-1" }),
    send: (body) => (body.msgtype === "image"
      ? Response.json({ errcode: 45009, errmsg: "api freq out of limit" })
      : Response.json({ errcode: 0 })),
  });
  const sender = createWecomKfReplySender(c, {
    fetch: mock.fetch,
    now: () => 1_000_000,
    send: async (_target: WecomKfTarget, text: string) => {
      textSent.push(text);
      return true;
    },
  });

  const result = await sender(TARGET, [
    { type: "text", text: "已发送" },
    { type: "image", ordinal: 2, bytes: PNG, mime: "image/png" },
    { type: "text", text: "不应发送" },
  ]);

  expect(result.ok).toBe(false);
  expect(result.sent).toBe(1);
  expect(result.imageOrdinals).toEqual([]);
  expect(result.failure).toMatchObject({ index: 1, ordinal: 2, code: "send_failed" });
  expect(result.failure?.message).toContain("45009");
  expect(textSent).toEqual(["已发送"]);
});

test("sendWecomKfReply serializes replies on the existing per-root queue", async () => {
  const state = newWecomKfState();
  const seen: string[] = [];
  let release!: () => void;
  const barrier = new Promise<void>((resolve) => { release = resolve; });
  const sender: WecomKfReplySender = async (_target, parts) => {
    const first = parts[0];
    if (first?.type === "text") seen.push(first.text);
    if (seen.length === 1) await barrier;
    return { ok: true, sent: parts.length, imageOrdinals: [], failure: null };
  };

  const first = sendWecomKfReply(state, "root-1", TARGET, [{ type: "text", text: "first" }], sender);
  await Bun.sleep(0);
  const second = sendWecomKfReply(state, "root-1", TARGET, [{ type: "text", text: "second" }], sender);
  await Bun.sleep(0);
  expect(seen).toEqual(["first"]);

  release();
  await Promise.all([first, second]);
  expect(seen).toEqual(["first", "second"]);
});
