import { expect, test } from "bun:test";
import { Directory, sameSession, scopedPath, summaryOf, type Workspace } from "../ui/workspaces";

function storage(): Storage {
  const data = new Map<string, string>();
  return {
    get length() {
      return data.size;
    },
    key(i) {
      return [...data.keys()][i] ?? null;
    },
    getItem(k) {
      return data.get(k) ?? null;
    },
    setItem(k, v) {
      data.set(k, v);
    },
    removeItem(k) {
      data.delete(k);
    },
    clear() {
      data.clear();
    },
  };
}
const summary = { hostId: "one", device: "device", pending: 1, unread: 2, running: 3 };
const row: Workspace = { id: "one", base: "https://a.example", credential: "vb_a", hostId: "one", device: "device" };

test("old address is imported once without giving the desktop host the remote token", () => {
  const store = storage();
  store.setItem("vicbot.serverUrl", "https://a.example/");
  store.setItem("vicbot.token", "vb_a");
  const d = new Directory(store);
  d.init(false);
  d.init(false);
  expect(d.list().length).toBe(2);
  expect(d.get("home")?.credential).toBeNull();
  expect(d.get(d.preferred)).toMatchObject({ base: row.base, credential: row.credential });
  expect(store.getItem("vicbot.token")).toBeNull();
});
test("invalid legacy URL cannot send its token to the local machine", () => {
  const store = storage();
  store.setItem("vicbot.serverUrl", "http://user@bad/");
  store.setItem("vicbot.token", "vb_a");
  const d = new Directory(store);
  d.init(false);
  expect(d.list()).toEqual([{ id: "home", base: "", credential: null }]);
});
test("two windows with identical names and device ids cannot overwrite each other", () => {
  const store = storage(),
    a = new Directory(store),
    b = new Directory(store);
  a.init(false);
  const first = a.add(row.base, row.credential, summary);
  const second = b.add("https://b.example", "vb_b", { ...summary, hostId: "two" });
  a.update(first, { alias: "Lab" });
  b.update(second, { alias: "Lab" });
  expect(a.list().length).toBe(3);
  expect(a.get(second.id)?.credential).toBe("vb_b");
  expect(scopedPath("/v1/tasks?id=1", first)).not.toEqual(scopedPath("/v1/tasks?id=1", second));
  const next = b.add(first.base, "vb_new", summary);
  expect(sameSession(first, next)).toBeFalse();
  expect(() => a.update(first, { expired: true })).toThrow();
  expect(b.get(first.id)?.credential).toBe("vb_new");
  b.remove(second.id);
  expect(a.get(first.id)?.credential).toBe("vb_new");
});
test("summary requests pin identity and refuse redirects, mismatched hosts and malformed replies", async () => {
  const reply = (body: unknown) =>
    (async (url: string, init: RequestInit) => {
      expect(url).toBe("https://a.example/v1/workspace?_workspace=one%3Adevice");
      expect(init.redirect).toBe("error");
      expect(new Headers(init.headers).get("authorization")).toBe("Bearer vb_a");
      return Response.json(body);
    }) as unknown as typeof fetch;
  expect(await summaryOf(row, reply(summary))).toEqual(summary);
  for (const invalid of [{ ...summary, hostId: "two" }, { ...summary, device: "other" }, { ...summary, pending: -1 }, {}]) {
    await expect(summaryOf(row, reply(invalid))).rejects.toThrow();
  }
  await expect(summaryOf({ ...row, expired: true }, reply(summary))).rejects.toThrow("401");
});
