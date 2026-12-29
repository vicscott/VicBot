import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { db, Store, useStore } from "../src/store";
import { createTask } from "../src/engine/create";
import { saveSource } from "../src/library";
import {
  createReadingHandoff,
  readingHandoffAllows,
  readingHandoffsFor,
  redeemReadingHandoff,
  revokeReadingHandoff,
  ReadingHandoffError,
} from "../src/reading-handoff";
import type { Actor } from "../src/engine/tasks";
import type { Task } from "../src/types";

const phone: Actor = { device: "d_phone", scope: "full" };
const desktop: Actor = { device: "d_desktop", scope: "full" };
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "vicbot-reading-handoff-"));
  process.env.VICBOT_WORK_DIR = join(dir, "work");
  process.env.VICBOT_HOME = dir;
  useStore(new Store(":memory:"));
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

function reading(owner = phone.device): Task {
  const task = createTask({
    goal: "阅读并总结这篇公众号文章\nhttps://mp.weixin.qq.com/s/handoff",
    route: "explore",
    effort: "quick",
    contract: { acceptance: [], constraints: ["保留原文引用"], artifacts: [] },
    meta: {
      articleReading: "1",
      articleUrl: "https://mp.weixin.qq.com/s/handoff",
      readingOwner: owner,
      readingChannel: "app",
      readingConversationId: owner,
      actorDevice: owner,
      actorScope: "full",
    },
  });
  const saved = saveSource(
    { url: "https://mp.weixin.qq.com/s/handoff", articleUrl: "https://mp.weixin.qq.com/s/handoff", title: "跨设备接续", taskId: task.id },
    phone,
  ).item;
  return db().patchTask(task.id, {
    meta: { ...task.meta, articleSourceId: saved.id, readingSourceId: saved.id, readingSourceUrl: saved.url },
  })!;
}

describe("reading handoff", () => {
  test("only the owning device offers, and the receiver continues the same task, source and decision", () => {
    const task = reading();
    expect(() => createReadingHandoff(task.id, desktop)).toThrow(ReadingHandoffError);

    const offer = createReadingHandoff(task.id, phone);
    expect(offer.code).toHaveLength(8);
    expect(offer.handoff).toMatchObject({ taskId: task.id, sourceDevice: phone.device, targetDevice: null, state: "offered" });
    expect(db().db.query("SELECT code_hash FROM reading_handoffs").get()).not.toEqual({ code_hash: offer.code });

    // An unredeemed code grants nothing, and the offering device cannot redeem its own code.
    expect(readingHandoffAllows(task.id, desktop.device)).toBe(false);
    expect(() => redeemReadingHandoff(offer.code, phone)).toThrow(/other device/);

    const continued = redeemReadingHandoff(offer.code, desktop);
    expect(continued.handoff).toMatchObject({ targetDevice: desktop.device, targetScope: "full", state: "redeemed" });
    expect(continued.task).toMatchObject({ id: task.id, goal: task.goal, contract: task.contract });
    expect(continued.source).toMatchObject({ id: db().task(task.id)!.meta.articleSourceId });
    expect(continued.decisions).toEqual({
      goal: task.goal,
      status: task.status,
      acceptance: task.contract.acceptance,
      constraints: task.contract.constraints,
      artifacts: task.contract.artifacts,
      result: task.result,
    });
    expect(readingHandoffAllows(task.id, desktop.device)).toBe(true);
    expect(readingHandoffsFor(desktop).map((entry) => entry.id)).toContain(offer.handoff.id);
    expect(() => redeemReadingHandoff(offer.code, { device: "d_tablet", scope: "full" })).toThrow(/already used/);
  });

  test("a changed source cannot be bypassed by a code issued against the old version", () => {
    const task = reading();
    const offer = createReadingHandoff(task.id, phone);
    const source = db().savedSource(db().task(task.id)!.meta.articleSourceId!)!;
    db().putSavedSource({ ...source, updatedAt: source.updatedAt + 1_000 });

    expect(() => redeemReadingHandoff(offer.code, desktop)).toThrow(/source changed/);
    expect(readingHandoffAllows(task.id, desktop.device)).toBe(false);
    const listed = readingHandoffsFor(phone)[0]!;
    expect(listed).toMatchObject({ state: "revoked", stale: true, revokedReason: "source-changed" });
  });

  test('redeemed access is pinned to the same source and version', () => {
    const task = reading();
    const offer = createReadingHandoff(task.id, phone);
    redeemReadingHandoff(offer.code, desktop);
    const source = db().savedSource(db().task(task.id)!.meta.articleSourceId!)!;
    db().putSavedSource({...source,updatedAt:source.updatedAt+1_000});
    expect(readingHandoffAllows(task.id,desktop.device)).toBe(false);
    expect(readingHandoffsFor(desktop)[0]!.stale).toBe(true);
  });

  test("revocation stops the receiver without taking away the owner's own access", () => {
    const task = reading();
    const offer = createReadingHandoff(task.id, phone);
    redeemReadingHandoff(offer.code, desktop);
    expect(readingHandoffAllows(task.id, desktop.device)).toBe(true);

    expect(() => revokeReadingHandoff(offer.handoff.id, { device: "d_other", scope: "full" })).toThrow(/another device/);
    const revoked = revokeReadingHandoff(offer.handoff.id, phone);
    expect(revoked.state).toBe("revoked");
    expect(readingHandoffAllows(task.id, desktop.device)).toBe(false);
    // The original device was never granted through the handoff; its own reading remains its own.
    expect(db().task(task.id)!.meta.readingOwner).toBe(phone.device);
    expect(revokeReadingHandoff(offer.handoff.id, desktop).state).toBe("revoked");
  });

  test("the trusted local host may hand off a channel-owned reading, but a paired full device may not", () => {
    const task = reading("wechat:reader");
    expect(() => createReadingHandoff(task.id, desktop)).toThrow(/owns this reading/);
    const offer = createReadingHandoff(task.id, { device: "local", scope: "full" });
    expect(offer.handoff.sourceDevice).toBe("wechat:reader");
    expect(redeemReadingHandoff(offer.code, desktop).task.id).toBe(task.id);
  });
});
