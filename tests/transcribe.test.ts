import { expect, test } from "bun:test";
import {
  TranscriptionError,
  audioMime,
  transcribeAudio,
  transcribeRequest,
  transcriptionConfig,
  transcriptionLanguage,
  type TranscriptionConfig,
} from "../src/transcribe";

const cfg: TranscriptionConfig = {
  endpoint: "https://asr.example.test/v1/audio/transcriptions",
  apiKey: "sk-secret-value",
  model: "whisper-1",
  language: "zh",
  prompt: null,
  maxBytes: 1024,
  timeoutMs: 1000,
};

test("transcription is off without an endpoint and accepts a local server without a key", () => {
  expect(transcriptionConfig({})).toBeNull();
  const local = transcriptionConfig({ VICBOT_ASR_URL: "http://127.0.0.1:8080/v1/audio/transcriptions", VICBOT_ASR_LANGUAGE: "zh-CN" })!;
  expect(local.apiKey).toBeNull();
  expect(local.language).toBe("zh-CN");
  expect(local.model).toBe("whisper-1");
  expect(transcriptionConfig({ VICBOT_ASR_URL: "file:///tmp/asr" })).toBeNull();
  expect(transcriptionConfig({ VICBOT_ASR_URL: "https://user:pass@asr.test/v1" })).toBeNull();
  expect(transcriptionConfig({ OPENAI_API_KEY: "sk-test" })?.endpoint).toContain("api.openai.com");
});

test("audio types are normalized without losing the media type", () => {
  expect(audioMime("audio/webm;codecs=opus")).toEqual({ mime: "audio/webm", extension: "webm" });
  expect(audioMime("audio/mp4")).toEqual({ mime: "audio/mp4", extension: "m4a" });
  expect(audioMime("application/octet-stream")).toBeNull();
  expect(audioMime("audio/amr")).toBeNull();
  expect(transcriptionLanguage("zh-CN")).toBe("zh-CN");
  expect(transcriptionLanguage("not a language")).toBeNull();
});

test("the provider receives the audio, model and language and only text is returned", async () => {
  let seen: RequestInit | null = null;
  const fakeFetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    seen = init ?? null;
    return Response.json({ text: "  这是一次语音输入。  " });
  }) as typeof fetch;
  const result = await transcribeAudio(new Uint8Array([1, 2, 3]), "audio/webm;codecs=opus", {}, cfg, { fetch: fakeFetch });
  expect(result).toEqual({ text: "这是一次语音输入。", model: "whisper-1", provider: "asr.example.test" });
  expect(new Headers(seen!.headers).get("authorization")).toBe("Bearer sk-secret-value");
  const form = seen!.body as FormData;
  expect(form.get("model")).toBe("whisper-1");
  expect(form.get("language")).toBe("zh");
  expect((form.get("file") as File).type).toBe("audio/webm");
  expect((form.get("file") as File).name).toBe("speech.webm");
});

test("a provider error is bounded and the API key is redacted", async () => {
  const fakeFetch = (async () => Response.json({ error: { message: "bad key sk-secret-value" } }, { status: 401 })) as unknown as typeof fetch;
  try {
    await transcribeAudio(new Uint8Array([1]), "audio/ogg", {}, cfg, { fetch: fakeFetch });
    throw new Error("expected a failure");
  } catch (err) {
    expect(err).toBeInstanceOf(TranscriptionError);
    expect((err as Error).message).toContain("[redacted]");
    expect((err as Error).message).not.toContain("sk-secret-value");
  }
});

test("the request reader enforces the declared type and byte cap before calling the provider", async () => {
  const wrongType = new Request("http://vic.test/v1/transcribe", { method: "POST", headers: { "content-type": "text/plain" }, body: "hello" });
  await expect(transcribeRequest(wrongType, cfg)).rejects.toBeInstanceOf(TranscriptionError);

  const tooLarge = new Request("http://vic.test/v1/transcribe", {
    method: "POST",
    headers: { "content-type": "audio/ogg", "content-length": "2048" },
    body: new Uint8Array(8),
  });
  await expect(transcribeRequest(tooLarge, cfg)).rejects.toThrow("larger than");
});

test("a language override is validated and passed to the provider", async () => {
  let form: FormData | null = null;
  const fakeFetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    form = init?.body as FormData;
    return Response.json({ text: "ok" });
  }) as unknown as typeof fetch;
  await transcribeAudio(new Uint8Array([1]), "audio/mpeg", { language: "en" }, cfg, { fetch: fakeFetch });
  expect(form!.get("language")).toBe("en");
  await expect(transcribeAudio(new Uint8Array([1]), "audio/mpeg", { language: "?" }, cfg, { fetch: fakeFetch })).rejects.toThrow("language");
});

test("the provider timeout also covers a stalled response body", async () => {
  const streamFetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        const timer = setTimeout(() => controller.enqueue(new TextEncoder().encode('{"text":"late"}')), 100);
        init?.signal?.addEventListener(
          "abort",
          () => {
            clearTimeout(timer);
            controller.error(new DOMException("aborted", "AbortError"));
          },
          { once: true },
        );
      },
    });
    return new Response(body, { headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  await expect(transcribeAudio(new Uint8Array([1]), "audio/ogg", {}, cfg, { fetch: streamFetch, timeoutMs: 10 })).rejects.toThrow(/timed out/);
});
