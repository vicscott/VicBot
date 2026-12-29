import { openAttempt } from "../src/engine/attempt";
import { beforeEach, expect, test } from "bun:test";
import { db, Store, useStore } from "../src/store";
import { createTask } from "../src/engine/create";
import { mailPost } from "../src/mailbox-http";
import { activities } from "../src/activity";
import { rolePolicy } from "../src/engine/execute";
import { policyFor } from "../src/engine/policy";
const actor = { scope: "full" as const, device: "phone" };
const accounts = () =>
  ["alpha", "beta"].map((id) => ({
    id,
    email: id + "@example.invalid",
    label: id,
    provider: "custom" as const,
    connected: true,
    createdAt: 1,
  }));
beforeEach(() => {
  useStore(new Store(":memory:"));
});
function setup() {
  const t = createTask({ goal: "mail", route: "operate", trust: "full", effort: "quick" });
  openAttempt(db().patchTask(t.id, { status: "working" })!);
  const request = (phase: string, id = "op") => ({
    type: "send",
    account: "alpha",
    to: ["receiver@example.invalid"],
    subject: "fixture",
    text: "private payload",
    operator: { phase, id, taskId: t.id },
  });
  return { t, request };
}
test("operator requires an exact full-device grant and claims before asynchronous delivery", async () => {
  const { t, request } = setup();
  expect(rolePolicy(t, { purpose: "work", templateRole: "operate" }, policyFor("quick", "full", t.budget))).toMatchObject({
    network: false,
    web: false,
    trust: "read",
    sandbox: "read-only",
  });
  let sends = 0;
  const deps = {
    accounts,
    perform: async () => {
      sends++;
      await Bun.sleep(5);
    },
  };
  const execute = request("execute");
  await expect(mailPost(execute, actor, deps)).rejects.toThrow();
  await expect(mailPost(request("authorize"), { ...actor, scope: "standard" }, deps)).rejects.toThrow();
  await mailPost(request("authorize"), actor, deps);
  for (const changed of [
    { account: "beta" },
    { to: ["other@example.invalid"] },
    { text: "other" },
    { type: "move", uid: "3", to: "archive" },
  ])
    await expect(mailPost({ ...execute, ...changed }, actor, deps)).rejects.toThrow();
  await expect(mailPost(execute, { ...actor, device: "laptop" }, deps)).rejects.toThrow();
  await expect(
    mailPost(execute, actor, { ...deps, accounts: () => accounts().map((a) => ({ ...a, createdAt: 2 })) }),
  ).rejects.toThrow();
  expect(sends).toBe(0);
  const results = await Promise.all([mailPost(execute, actor, deps), mailPost(execute, actor, deps)]);
  expect(results).toEqual([
    { id: "op", state: "completed" },
    { id: "op", state: "unknown" },
  ]);
  expect(await mailPost(execute, actor, deps)).toEqual({ id: "op", state: "completed" });
  expect(sends).toBe(1);
  expect(
    activities(db().db, t.id, 0)
      .filter((a) => a.source === "operator")
      .map((a) => [a.bot, a.phase]),
  ).toEqual([
    ["operator", "authorized"],
    ["operator", "unknown"],
    ["operator", "completed"],
  ]);
  expect(JSON.stringify(db().db.query("SELECT * FROM operator_grants").all())).not.toContain("private payload");
});
test("a replacement attempt cannot use authorization from the previous turn", async () => {
  const { t, request } = setup();
  const deps = {
    accounts,
    perform: async () => {
      throw Error("unexpected dispatch");
    },
  };
  await mailPost(request("authorize"), actor, deps);
  openAttempt(db().task(t.id)!);
  await expect(mailPost(request("execute"), actor, deps)).rejects.toThrow("stale");
});

test("revocation, goal change, expiry and unknown outcome all prevent dispatch", async () => {
  const { t, request } = setup();
  let sends = 0;
  const deps = {
    accounts,
    perform: async () => {
      sends++;
      throw Error("lost acknowledgment");
    },
  };
  const post = (phase: string, id: string) => mailPost(request(phase, id), actor, deps);
  for (const id of ["expired", "changed", "revoked", "lost"]) await post("authorize", id);
  db().db.exec("UPDATE operator_grants SET expires=0 WHERE id='expired'");
  await expect(post("execute", "expired")).rejects.toThrow();
  await post("revoke", "revoked");
  expect(await post("execute", "revoked")).toMatchObject({ state: "revoked" });
  await expect(post("execute", "lost")).rejects.toThrow("lost acknowledgment");
  expect(await post("execute", "lost")).toMatchObject({ state: "unknown" });
  db().patchTask(t.id, { goal: "different" });
  await expect(post("execute", "changed")).rejects.toThrow();
  expect(sends).toBe(1);
});
