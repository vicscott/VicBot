import { afterEach, beforeEach, expect, test } from "bun:test";
import { feedbackRows, feedbackTick, setFeedbackSender, submitFeedback } from "../src/feedback";
import { Store, useStore } from "../src/store";
import { blockedReason, type UpdateStatus } from "../src/update";

const saved = process.env.VICBOT_AGENTLY_CLI;

beforeEach(() => {
  useStore(new Store(":memory:"));
});

afterEach(() => {
  setFeedbackSender(null);
  if (saved === undefined) delete process.env.VICBOT_AGENTLY_CLI;
  else process.env.VICBOT_AGENTLY_CLI = saved;
});

test("feedback is stored, mailed with only what was typed, and redacts shaped secrets", async () => {
  const mails: { to: string; subject: string; body: string }[] = [];
  setFeedbackSender(async (to, subject, body) => void mails.push({ to, subject, body }));
  const r = await submitFeedback({ text: "The board is great. my password is hunter22", contact: "me@example.com", page: "#home" }, "local");
  expect(r).toMatchObject({ delivered: true, status: "sent", mailto: null });
  expect(mails).toHaveLength(1);
  expect(mails[0]!.to).toContain("@");
  expect(mails[0]!.subject).toStartWith("VicBot feedback: The board is great.");
  expect(mails[0]!.body).toContain("Contact: me@example.com");
  expect(mails[0]!.body).not.toContain("hunter22");
  expect(feedbackRows("sent")).toHaveLength(1);
});

test("a failed send stays pending with a mailto fallback and is retried by the timer", async () => {
  let fail = true;
  const mails: string[] = [];
  setFeedbackSender(async (_to, subject) => {
    if (fail) throw new Error("network down");
    mails.push(subject);
  });
  const r = await submitFeedback({ text: "Dark mode please" }, "local");
  expect(r.delivered).toBe(false);
  expect(r.status).toBe("pending");
  expect(r.mailto).toStartWith("mailto:");
  expect(decodeURIComponent(r.mailto!)).toContain("Dark mode please");
  fail = false;
  await feedbackTick(Date.now() + 11 * 60 * 1000);
  expect(mails).toHaveLength(1);
  expect(feedbackRows("pending")).toEqual([]);
});

test("feedback input is validated and rate limited", async () => {
  setFeedbackSender(async () => undefined);
  await expect(submitFeedback({ text: "  " }, "local")).rejects.toThrow("write some feedback");
  await expect(submitFeedback({ text: "hi", contact: "not an email" }, "local")).rejects.toThrow("email address");
  await expect(submitFeedback({ text: "x".repeat(5001) }, "local")).rejects.toThrow("5000");
  for (let i = 0; i < 10; i++) await submitFeedback({ text: `note ${i}` }, "local");
  await expect(submitFeedback({ text: "one more" }, "local")).rejects.toThrow("too much feedback");
});

test("an update is applied only as a clean fast-forward", () => {
  const base: UpdateStatus = { supported: true, problem: null, branch: "main", upstream: "origin/main", current: "a", latest: "b", behind: 2, ahead: 0, dirty: false, commits: [], checkedAt: 1 };
  expect(blockedReason(base)).toBeNull();
  expect(blockedReason({ ...base, behind: 0 })).toBe("already up to date");
  expect(blockedReason({ ...base, dirty: true })).toContain("uncommitted");
  expect(blockedReason({ ...base, ahead: 1 })).toContain("local commit");
  expect(blockedReason({ ...base, supported: false, problem: "not a git checkout" })).toBe("not a git checkout");
});
