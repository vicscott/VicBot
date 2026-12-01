/**
 * Speech-to-text as a small, replaceable capability.
 *
 * Audio is sent to one configured OpenAI-compatible transcription endpoint and is never stored by
 * VicBot. The endpoint can be a hosted service or a local server on the same host; there is no
 * built-in model. The API key is optional so a local server can run without one.
 */

export const TRANSCRIPTION = {
  defaultBytes: 20 * 1024 * 1024,
  maxBytes: 25 * 1024 * 1024,
  maxResponseBytes: 1024 * 1024,
  defaultTimeoutMs: 90_000,
  maxTextChars: 20_000,
};

/** Settings a generated service file must carry so voice input survives a restart. */
export const TRANSCRIPTION_ENV_KEYS = [
  "VICBOT_ASR_URL",
  "VICBOT_ASR_API_KEY",
  "VICBOT_ASR_MODEL",
  "VICBOT_ASR_LANGUAGE",
  "VICBOT_ASR_PROMPT",
  "VICBOT_ASR_MAX_BYTES",
  "VICBOT_ASR_TIMEOUT_MS",
  "OPENAI_API_KEY",
] as const;

export interface TranscriptionConfig {
  endpoint: string;
  apiKey: string | null;
  model: string;
  language: string | null;
  prompt: string | null;
  maxBytes: number;
  timeoutMs: number;
}

export interface TranscriptionResult {
  text: string;
  model: string;
  provider: string;
}

export class TranscriptionError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

interface ParsedMime {
  mime: string;
  extension: string;
}

const AUDIO_MIMES = new Map<string, string>([
  ["audio/webm", "webm"],
  ["audio/ogg", "ogg"],
  ["audio/oga", "ogg"],
  ["audio/mp4", "m4a"],
  ["audio/m4a", "m4a"],
  ["audio/x-m4a", "m4a"],
  ["audio/mpeg", "mp3"],
  ["audio/mp3", "mp3"],
  ["audio/wav", "wav"],
  ["audio/x-wav", "wav"],
  ["audio/wave", "wav"],
  ["audio/flac", "flac"],
  ["audio/x-flac", "flac"],
]);

function positiveInt(raw: string | undefined, fallback: number, max: number): number {
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 && n <= max ? n : fallback;
}

function validLanguage(raw: string | undefined | null): string | null {
  const value = raw?.trim();
  if (!value) return null;
  return /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})?$/.test(value) ? value : null;
}

/** Read configuration once; null means the daemon should hide voice input instead of failing later. */
export function transcriptionConfig(env: NodeJS.ProcessEnv = process.env): TranscriptionConfig | null {
  const endpoint = env.VICBOT_ASR_URL?.trim() || (env.OPENAI_API_KEY?.trim() ? "https://api.openai.com/v1/audio/transcriptions" : "");
  if (!endpoint) return null;
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return null;
  }
  if (!/^https?:$/.test(url.protocol) || /^[a-z]+:\/\/[^/]*@/i.test(url.href)) return null;
  const apiKey = env.VICBOT_ASR_API_KEY?.trim() || env.OPENAI_API_KEY?.trim() || null;
  return {
    endpoint: url.toString(),
    apiKey,
    model: env.VICBOT_ASR_MODEL?.trim() || "whisper-1",
    language: validLanguage(env.VICBOT_ASR_LANGUAGE ?? undefined),
    prompt: env.VICBOT_ASR_PROMPT?.trim() || null,
    maxBytes: positiveInt(env.VICBOT_ASR_MAX_BYTES, TRANSCRIPTION.defaultBytes, TRANSCRIPTION.maxBytes),
    timeoutMs: positiveInt(env.VICBOT_ASR_TIMEOUT_MS, TRANSCRIPTION.defaultTimeoutMs, 10 * 60_000),
  };
}

export function transcriptionConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return transcriptionConfig(env) !== null;
}

/** A Content-Type may carry codec parameters; only the media type selects the upload filename. */
export function audioMime(raw: string | null): ParsedMime | null {
  const mime = (raw ?? "").split(";")[0]!.trim().toLowerCase();
  const extension = AUDIO_MIMES.get(mime);
  return extension ? { mime, extension } : null;
}

export function transcriptionLanguage(raw: string | null): string | null {
  return validLanguage(raw);
}

function clip(text: string, max = TRANSCRIPTION.maxTextChars): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

function redact(cfg: TranscriptionConfig, value: unknown): string {
  let message = value instanceof Error ? value.message : String(value);
  if (cfg.apiKey) message = message.split(cfg.apiKey).join("[redacted]");
  return message.slice(0, 500);
}

async function responseText(res: Response, max: number): Promise<string> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > max) {
        await reader.cancel().catch(() => {});
        throw new TranscriptionError(502, "the transcription service returned too much data");
      }
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {}
  }
  return text + decoder.decode();
}

function providerName(endpoint: string): string {
  try {
    return new URL(endpoint).hostname;
  } catch {
    return "transcription service";
  }
}

export interface TranscribeDeps {
  fetch?: typeof fetch;
  /** Test seam; production uses the configured timeout. */
  timeoutMs?: number;
}

/**
 * Send one audio clip to the configured provider. `language` overrides the configured default.
 * The provider sees the audio and optional prompt; the audio is not written to disk here.
 */
export async function transcribeAudio(
  bytes: Uint8Array,
  contentType: string,
  opts: { language?: string | null } = {},
  cfg: TranscriptionConfig | null = transcriptionConfig(),
  deps: TranscribeDeps = {},
): Promise<TranscriptionResult> {
  if (!cfg) throw new TranscriptionError(503, "voice transcription is not configured on this host");
  if (!bytes.length) throw new TranscriptionError(400, "the recording is empty");
  if (bytes.byteLength > cfg.maxBytes) {
    throw new TranscriptionError(413, `the recording is larger than ${Math.max(1, Math.floor(cfg.maxBytes / 1024 / 1024))} MiB`);
  }
  const media = audioMime(contentType);
  if (!media) throw new TranscriptionError(415, "unsupported audio type; send WebM, Ogg, MP4/M4A, MP3, WAV or FLAC");
  const language = opts.language === undefined ? cfg.language : transcriptionLanguage(opts.language);
  if (opts.language && !language) throw new TranscriptionError(400, "language must look like zh, en or zh-CN");

  const form = new FormData();
  form.append("file", new Blob([bytes as BlobPart], { type: media.mime }), `speech.${media.extension}`);
  form.append("model", cfg.model);
  form.append("response_format", "json");
  if (language) form.append("language", language);
  if (cfg.prompt) form.append("prompt", cfg.prompt);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), deps.timeoutMs ?? cfg.timeoutMs);
  let res: Response;
  let raw: string;
  try {
    res = await (deps.fetch ?? fetch)(cfg.endpoint, {
      method: "POST",
      headers: cfg.apiKey ? { authorization: `Bearer ${cfg.apiKey}` } : undefined,
      body: form,
      signal: controller.signal,
      redirect: "error",
    });
    raw = await responseText(res, TRANSCRIPTION.maxResponseBytes);
  } catch (err) {
    if (err instanceof TranscriptionError) throw err;
    const aborted = controller.signal.aborted;
    throw new TranscriptionError(502, aborted ? "the transcription service timed out" : `could not reach the transcription service: ${redact(cfg, err)}`);
  } finally {
    clearTimeout(timer);
  }

  let data: Record<string, unknown> | null = null;
  try {
    data = raw ? (JSON.parse(raw) as Record<string, unknown>) : null;
  } catch {}
  if (!res.ok) {
    const detail =
      data && typeof data.error === "object" && data.error && typeof (data.error as Record<string, unknown>).message === "string"
        ? String((data.error as Record<string, unknown>).message)
        : raw.trim() || res.statusText;
    throw new TranscriptionError(502, `the transcription service refused the recording: ${clip(redact(cfg, detail), 300)}`);
  }
  const text = data && typeof data.text === "string" ? data.text.trim() : "";
  if (!text) throw new TranscriptionError(502, "the transcription service returned no text");
  return { text: clip(text), model: cfg.model, provider: providerName(cfg.endpoint) };
}

/** Read a raw audio request without buffering past the configured cap. */
export async function transcribeRequest(
  req: Request,
  cfg: TranscriptionConfig | null = transcriptionConfig(),
  deps: TranscribeDeps = {},
): Promise<TranscriptionResult> {
  if (!cfg) throw new TranscriptionError(503, "voice transcription is not configured on this host");
  const media = audioMime(req.headers.get("content-type"));
  if (!media) throw new TranscriptionError(415, "unsupported audio type; send WebM, Ogg, MP4/M4A, MP3, WAV or FLAC");
  const declared = Number(req.headers.get("content-length") ?? 0);
  if (declared > cfg.maxBytes) throw new TranscriptionError(413, `the recording is larger than ${Math.max(1, Math.floor(cfg.maxBytes / 1024 / 1024))} MiB`);
  if (!req.body) throw new TranscriptionError(400, "missing audio bytes");
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > cfg.maxBytes) {
        await reader.cancel().catch(() => {});
        throw new TranscriptionError(413, `the recording is larger than ${Math.max(1, Math.floor(cfg.maxBytes / 1024 / 1024))} MiB`);
      }
      chunks.push(value);
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {}
  }
  if (!total) throw new TranscriptionError(400, "the recording is empty");
  const bytes = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.byteLength;
  }
  const language = new URL(req.url).searchParams.get("language");
  return transcribeAudio(bytes, media.mime, { language }, cfg, deps);
}
