import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { VERSION } from "../src/config";
import { LogSink, redactCredentials, redactText, redactValue, sanitizeDetails, type LogDetails } from "../src/log";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function root(): string {
  const dir = mkdtempSync(join(tmpdir(), "vicbot-log-"));
  roots.push(dir);
  return dir;
}

function records(file: string): Record<string, unknown>[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

test("the JSONL sink writes an allowlisted private record", () => {
  const dir = root();
  const file = join(dir, "vicbot.jsonl");
  const sink = new LogSink({ file, env: {}, now: () => Date.UTC(2026, 0, 2, 3, 4, 5) });
  expect(sink.write("info", "daemon.started", { version: VERSION, count: 2, recovered: 1, taskId: "task-1", prompt: "never" } as unknown as LogDetails)).toBe(true);
  const [record] = records(file);
  expect(record!.ts).toBe("2026-01-02T03:04:05.000Z");
  expect(record!.level).toBe("info");
  expect(record!.event).toBe("daemon.started");
  expect(record!.version).toBe(VERSION);
  expect(record!.pid).toBe(process.pid);
  expect(record!.details).toEqual({ version: VERSION, count: 2, recovered: 1, taskId: "task-1" });
  if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
});

test("an error detail is serialized after redaction and truncation", () => {
  const dir = root();
  const file = join(dir, "vicbot.jsonl");
  const secret = "telegram-secret-value";
  const sink = new LogSink({ file, env: { VICBOT_TELEGRAM_TOKEN: secret } });
  const error = `${"é".repeat(1990)}${secret}`;
  expect(sink.write("error", "task.engine_error", { taskId: "task-2", error: new Error(error) })).toBe(true);
  const [record] = records(file);
  const details = record!.details as Record<string, unknown>;
  expect(details.error).toBeString();
  expect((details.error as string).length).toBeLessThanOrEqual(2000);
  expect(details.error as string).not.toContain(secret);
  expect(details.error as string).toContain("é");
  expect(sanitizeDetails({ error: new Error("boom") }).error).toBe("boom");
});

test("configured credentials and shaped secrets are redacted recursively", () => {
  const telegram = "123456:abcdefghijklmnopqrstuvwxyzABCDE";
  const aes = "wechat-aes-secret";
  const api = "sk-abcdefghijklmnopqrstuvwx";
  const env = { VICBOT_TELEGRAM_TOKEN: telegram, VICBOT_WECHAT_AES_KEY: aes, OPENAI_API_KEY: api };
  const text = `token ${telegram} aes ${aes} key ${api} Bearer abcdefghijklmnop https://example.test/cb?signature=sig-value&ok=1`;
  const redacted = redactText(text, env);
  expect(redacted).not.toContain(telegram);
  expect(redacted).not.toContain(aes);
  expect(redacted).not.toContain(api);
  expect(redacted).toContain("Bearer [redacted]");
  expect(redacted).toContain("signature=[redacted]");
  const nested = redactValue({ token: telegram, nested: { apiKey: api }, list: [`Bearer ${aes}`] }, env);
  expect(JSON.stringify(nested)).not.toContain(telegram);
  expect(JSON.stringify(nested)).not.toContain(api);
  expect(JSON.stringify(nested)).not.toContain(aes);

  // Unknown credential values are still removed when the key is recognizable, including camelCase
  // and header-style names that no configured environment value would match.
  const unknown = redactValue(
    { accessToken: "unknown-access", clientSecret: "unknown-client", headers: { "x-api-key": "unknown-header", cookie: "unknown-cookie" } },
    {},
  );
  expect(JSON.stringify(unknown)).not.toContain("unknown-");
});

test("credentials stated in words are redacted for memory", () => {
  const en = redactCredentials("My temporary lab Wi-Fi password is Blue-Heron-4471 (it rotates daily) — don't store it.", {});
  expect(en).not.toContain("Blue-Heron-4471");
  expect(en).toContain("password is [redacted]");
  expect(en).toContain("(it rotates daily)");
  expect(redactCredentials("服务器密码是 abc123，别告诉别人", {})).toBe("服务器密码是 [redacted]，别告诉别人");
  expect(redactCredentials("the api key: 'k-998877'.", {})).toBe("the api key: [redacted].");
  expect(redactCredentials("Did I give you any password earlier?", {})).toBe("Did I give you any password earlier?");
  expect(redactCredentials("The token budget is 50 calls.", {})).toBe("The token budget is 50 calls.");
});

test("rotation keeps a fixed backup count and never deletes unrelated files", () => {
  const dir = root();
  const file = join(dir, "vicbot.jsonl");
  const keep = join(dir, "notes.txt");
  writeFileSync(keep, "keep me");
  const sink = new LogSink({ file, maxBytes: 300, maxFiles: 2, env: {}, now: () => 1_700_000_000_000 });
  for (let i = 0; i < 5; i += 1) {
    expect(sink.write("info", "daemon.started", { count: i, reason: "x".repeat(160) })).toBe(true);
  }
  expect(existsSync(file)).toBe(true);
  expect(existsSync(`${file}.1`)).toBe(true);
  expect(existsSync(`${file}.2`)).toBe(true);
  expect(existsSync(`${file}.3`)).toBe(false);
  expect(records(`${file}.2`).length + records(`${file}.1`).length + records(file).length).toBe(3);
  expect(readFileSync(keep, "utf8")).toBe("keep me");

  // A restart uses the same bounded family and preserves what is already there.
  const restarted = new LogSink({ file, maxBytes: 300, maxFiles: 2, env: {} });
  expect(restarted.write("info", "daemon.stopped", { durationMs: 12 })).toBe(true);
  expect(existsSync(`${file}.3`)).toBe(false);
  expect(readFileSync(keep, "utf8")).toBe("keep me");
  expect(records(file)[0]!.event).toBe("daemon.stopped");
});

test.skipIf(process.platform === "win32")("a symlinked log directory is refused", () => {
  const dir = root();
  const real = join(dir, "real");
  const logs = join(dir, "logs");
  mkdirSync(real);
  symlinkSync(real, logs);
  const warnings: string[] = [];
  const sink = new LogSink({ file: join(logs, "vicbot.jsonl"), env: {}, warn: (message) => warnings.push(message) });
  expect(sink.write("info", "daemon.started")).toBe(false);
  expect(readdirSync(real)).toEqual([]);
  expect(warnings).toHaveLength(1);
});

test.skipIf(process.platform === "win32")("a symlinked log file is refused without touching its target", () => {
  const dir = root();
  const target = join(dir, "target.txt");
  const file = join(dir, "vicbot.jsonl");
  writeFileSync(target, "safe");
  symlinkSync(target, file);
  const warnings: string[] = [];
  const sink = new LogSink({ file, env: {}, warn: (message) => warnings.push(message) });
  expect(sink.write("info", "daemon.started")).toBe(false);
  expect(readFileSync(target, "utf8")).toBe("safe");
  expect(warnings).toHaveLength(1);
  expect(sink.write("info", "daemon.started")).toBe(false);
  expect(warnings).toHaveLength(1);
});

test.skipIf(process.platform === "win32")("a symlinked rotation target is refused before any rotation", () => {
  const dir = root();
  const file = join(dir, "vicbot.jsonl");
  const target = join(dir, "target.txt");
  const backup = `${file}.1`;
  writeFileSync(file, "x".repeat(400));
  writeFileSync(target, "safe");
  symlinkSync(target, backup);
  const warnings: string[] = [];
  const sink = new LogSink({ file, maxBytes: 100, maxFiles: 1, env: {}, warn: (message) => warnings.push(message) });
  expect(sink.write("info", "daemon.started", { reason: "new line" })).toBe(false);
  expect(readFileSync(file, "utf8")).toBe("x".repeat(400));
  expect(readFileSync(target, "utf8")).toBe("safe");
  expect(warnings).toHaveLength(1);
});

test("a logging failure warns once and never throws", () => {
  const dir = root();
  const file = join(dir, "not-a-file");
  mkdirSync(file);
  const warnings: string[] = [];
  const sink = new LogSink({ file, env: {}, warn: (message) => warnings.push(message) });
  expect(() => sink.write("error", "daemon.start_failed", { error: "boom" })).not.toThrow();
  expect(sink.write("error", "daemon.start_failed", { error: "again" })).toBe(false);
  expect(warnings).toHaveLength(1);
});
