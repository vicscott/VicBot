import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { badAddress, deliveryOf, follow, mailAccount, PROBLEMS } from "../ui/features/plugins/rules";

test("every translated problem is still a sentence the host says", () => {
  const host = ["feishu", "x", "telegram-plugin", "telegram-user-client"].map((name) => readFileSync(join(import.meta.dir, `../src/${name}.ts`), "utf8")).join("\n");
  for (const text of Object.keys(PROBLEMS)) expect(host).toContain(text);
});

test("an address only this machine can reach is refused, and X refuses plain http as well", () => {
  for (const url of ["http://127.0.0.1:7433", "http://localhost", "https://[::1]:8443", "http://0.0.0.0", "https://vic.localhost", "http://mac.local"]) expect(badAddress(url, false)).toBeTruthy();
  expect(badAddress("http://vic.example.com", false)).toBeNull();
  expect(badAddress("http://vic.example.com", true)).toContain("https");
  expect(badAddress("https://vic.example.com", true)).toBeNull();
  // Empty goes back to the default.
  expect(badAddress("", true)).toBeNull();
});

test("alerts reach the bot only for a public channel, and only when it has a private chat", () => {
  const bot = (configured: boolean, ...chats: boolean[]) => ({ configured, chats: chats.map((alone, i) => ({ id: String(i), private: alone })) });
  expect(deliveryOf("channel", bot(true, false, true))).toBe("telegram");
  expect(deliveryOf("channel", bot(true, false))).toBe("none");
  expect(deliveryOf("channel", bot(false, true))).toBe("none");
  expect(deliveryOf("user-read", bot(true, true))).toBe("none");
});

test("a mail password goes out as typed, and never for a provider that asks for none", () => {
  const custom = mailAccount({ provider: "custom", label: "", email: "a@b.c", password: "pass", imap: "imap.b.c", smtp: "smtp.b.c" }, " pass ");
  expect(custom).toEqual({ type: "account-add", provider: "custom", label: undefined, email: "a@b.c", password: " pass ", imap: { host: "imap.b.c", port: 993 }, smtp: { host: "smtp.b.c", port: 465 } });
  // The form leaves hidden fields out, but the password typed for the provider before is still in its field.
  expect(JSON.parse(JSON.stringify(mailAccount({ provider: "outlook", label: "Work" }, "typed for QQ")))).toEqual({ type: "account-add", provider: "outlook", label: "Work" });
});

test("a wait outlives a failed question, and ends when told, stopped or taken off the page", async () => {
  const page = { isConnected: true };
  const heard: string[] = [];
  const replies: (string | Error)[] = ["pending", new Error("offline"), "pending", "done", "one too many"];
  await new Promise<void>((end) => {
    follow(
      page as Node,
      async () => {
        const reply = replies.shift()!;
        if (reply instanceof Error) throw reply;
        return reply;
      },
      (answer) => {
        heard.push(answer);
        if (answer === "done") end();
        return answer !== "done";
      },
      (err) => heard.push(String(err)) > 0,
      0,
    );
  });
  await Bun.sleep(10);
  expect(heard).toEqual(["pending", "Error: offline", "pending", "done"]);

  /** Ends the wait while a question is on its way, then lets the answer arrive. */
  const answeredLate = async (end: (stop: () => void) => void) => {
    const asked = Promise.withResolvers<void>();
    const answer = Promise.withResolvers<string>();
    const stop = follow(page as Node, () => (asked.resolve(), answer.promise), (text) => heard.push(text) > 0, () => true, 0);
    await asked.promise;
    end(stop);
    answer.resolve("late");
    await Bun.sleep(10);
  };
  await answeredLate((stop) => stop());
  await answeredLate(() => void (page.isConnected = false));
  expect(heard).not.toContain("late");
});
