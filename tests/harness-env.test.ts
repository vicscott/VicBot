import { afterEach, expect, test } from "bun:test";
import { harnessEnv } from "../src/harness/proc";

const KEYS = ["VICBOT_WECHAT_TOKEN", "VICBOT_WECHAT_AES_KEY", "VICBOT_TELEGRAM_TOKEN", "VICBOT_ASR_API_KEY", "VICBOT_MODEL_TOKEN", "VICBOT_HOME"] as const;
const saved = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]));

afterEach(() => {
  for (const key of KEYS) {
    const value = saved[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

test("harness children inherit ordinary environment but not bridge credentials", () => {
  const fakeToken = ["not", "a", "real", "token"].join("-");
  process.env.VICBOT_WECHAT_TOKEN = fakeToken;
  process.env.VICBOT_WECHAT_AES_KEY = ["test", "wechat", "key"].join("-");
  process.env.VICBOT_TELEGRAM_TOKEN = fakeToken;
  process.env.VICBOT_ASR_API_KEY = ["test", "asr", "key"].join("-");
  process.env.VICBOT_MODEL_TOKEN = ["test", "model", "token"].join("-");
  process.env.VICBOT_HOME = "/tmp/vicbot-harness-env";
  const env = harnessEnv({ EXTRA: "kept" });
  expect(env.VICBOT_WECHAT_TOKEN).toBeUndefined();
  expect(env.VICBOT_WECHAT_AES_KEY).toBeUndefined();
  expect(env.VICBOT_TELEGRAM_TOKEN).toBeUndefined();
  expect(env.VICBOT_ASR_API_KEY).toBeUndefined();
  expect(env.VICBOT_MODEL_TOKEN).toBeUndefined();
  expect(env.VICBOT_HOME).toBe("/tmp/vicbot-harness-env");
  expect(env.EXTRA).toBe("kept");
});
