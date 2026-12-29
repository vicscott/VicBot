import { base } from "../cli-url";

/**
 * `vic social …` — the terminal door onto the social module.
 *
 * It is a client like `vic library`: the rows, the X account and the reply policy all live in the
 * daemon, so a channel, a phone and a terminal behave the same way. Read and save are separate
 * commands on purpose — `x read` shows the post and writes nothing, `x save` writes it, and `x reply`
 * only plans unless a confirmation code is passed back. Nothing here sends a reply on its own.
 */

const TOKEN = process.env.VICBOT_TOKEN;

const HELP = `vic social collect <paste|link> [--pick 1,2] [--note n] [--tag t] [--json]
                                     save the X posts and Xiaohongshu notes a forwarded message carries
vic social x read <link|id>          read one X post; saves nothing
vic social x save <link|id> [--note n] [--tag t]
                                     save that post with its author and original link
vic social x timeline [--limit n]    your recent posts, for an explicit pick
vic social x reply <link|id> --text "…" [--confirm CODE]
                                     plan a reply; it is sent only when the plan is re-run with --confirm
vic social xhs save <link|paste> [--title t] [--note n] [--tag t]
                                     save a shared Xiaohongshu note from the link and text only
vic social xhs read <link|paste> [--title t] [--note n] [--tag t] [--json]
                                     save, then read the note through the independent reader

An X post is read before it is saved, so the author and the address come from X rather than from
the sharer's link. A Xiaohongshu note is saved exactly as shared first; xhs read may then open
it, while xhs save never does. A reply is never sent automatically.`;

interface Parsed {
  rest: string[];
  flags: Record<string, string | true>;
}

function parse(argv: string[]): Parsed {
  const rest: string[] = [];
  const flags: Record<string, string | true> = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    if (!token.startsWith("--")) {
      rest.push(token);
      continue;
    }
    const eq = token.indexOf("=");
    if (eq > 0) {
      flags[token.slice(2, eq)] = token.slice(eq + 1);
      continue;
    }
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith("--")) {
      flags[token.slice(2)] = next;
      i++;
    } else {
      flags[token.slice(2)] = true;
    }
  }
  return { rest, flags };
}

const str = (value: string | true | undefined): string | undefined => (typeof value === "string" ? value : undefined);
const bool = (value: string | true | undefined): boolean => value === true || value === "1" || value === "true";

/** The person's words: every positional, in the order they were typed. */
const words = (rest: string[]): string => rest.join(" ").trim();

async function api<T>(path: string, payload: Record<string, unknown>): Promise<T> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (TOKEN) headers.authorization = `Bearer ${TOKEN}`;
  const url = base();
  let res: Response;
  try {
    res = await fetch(url + path, { method: "POST", headers, body: JSON.stringify(payload) });
  } catch {
    throw new Error(`cannot reach VicBot at ${url}. Start it with: vicbot start`);
  }
  const text = await res.text();
  let data = {} as T & { error?: string };
  if (text) {
    try {
      data = JSON.parse(text) as T & { error?: string };
    } catch {
      if (!res.ok) throw new Error(text.trim().slice(0, 200) || res.statusText);
      throw new Error(`VicBot returned a non-JSON response from ${path}`);
    }
  }
  if (!res.ok) throw new Error(data.error ?? res.statusText);
  return data;
}

/** `--pick 1,3-4` → the positions the person named, still 1-based. */
function picks(raw: string | undefined): number[] {
  if (!raw) return [];
  const out: number[] = [];
  for (const part of raw.split(",")) {
    const value = part.trim();
    if (!value) continue;
    const range = /^(\d+)\s*-\s*(\d+)$/.exec(value);
    if (range) {
      const from = Number(range[1]);
      const to = Number(range[2]);
      if (from > to) throw new Error(`--pick: ${value} is not a range`);
      for (let n = from; n <= to; n++) out.push(n);
      continue;
    }
    if (!/^\d+$/.test(value)) throw new Error(`--pick: "${value}" is not a link number`);
    out.push(Number(value));
  }
  return out;
}

interface XPostView {
  id: string;
  text: string;
  createdAt: string;
  url: string;
  author: { id: string; username: string; name: string };
}

interface ReplyPlanView {
  sent: false;
  target: { id: string; url: string; author: { username: string; name: string }; excerpt: string };
  text: string;
  characters: number;
  confirm: string;
  next: string;
}

interface SentReplyView {
  sent: true;
  id: string;
  url: string;
  target: { id: string; url: string; author: { username: string; name: string } };
}

interface SavedRow {
  id: string;
  url: string;
  title: string | null;
  authors?: string[];
  originDetail: string | null;
}

interface SavedResponse {
  item: SavedRow;
  created: boolean;
  mergedBy?: "url" | "doi" | "article";
}

interface CollectedView {
  index: number;
  kind: string;
  shared: string;
  url: string | null;
  saved: boolean;
  reason: string | null;
  duplicate: boolean;
  item: SavedRow | null;
  created: boolean | null;
}

interface CollectView {
  shares: { kind: string; url: string }[];
  selected: number[];
  needsSelection: boolean;
  results: CollectedView[];
  saved: number;
  duplicates: number;
}

interface XhsReadView {
  status: string;
  read: boolean;
  noteId: string | null;
  title: string | null;
  author: string | null;
  publishedAt: string | null;
  tags: string[];
  images: string[];
  reason: string | null;
}

interface XhsHandleView {
  shares: { item: SavedRow; created: boolean; canonicalUrl: string; noteId: string | null; title: string | null }[];
  reads: XhsReadView[];
  saved: number;
  reply: string;
}

function printSaved(result: SavedResponse): void {
  const row = result.item;
  console.log(`${result.created ? "saved" : result.mergedBy === "url" ? "already saved; merged" : "already saved; merged"} ${row.id}  ${row.title ?? row.url}`);
  console.log(`  ${row.url}`);
  if (row.authors?.length) console.log(`  ${row.authors.join(", ")}`);
  if (row.originDetail) console.log(`  ${row.originDetail}`);
}

function printXhs(view: XhsHandleView, json: boolean): void {
  if (json) {
    console.log(JSON.stringify(view, null, 2));
    return;
  }
  if (!view.shares.length) {
    console.log("No Xiaohongshu link in that message.");
    return;
  }
  for (const share of view.shares) {
    console.log(`${share.created ? "saved" : "already saved; merged"} ${share.item.id}  ${share.item.title ?? share.canonicalUrl}`);
    console.log(`  ${share.item.url}`);
  }
  const read = view.reads[0];
  if (!read) {
    console.log("\nOnly the share text and link were saved; the page was not read.");
    return;
  }
  console.log(`\nread: ${read.status}${read.read ? " (body saved)" : " (no body saved)"}`);
  if (read.title) console.log(`  ${read.title}`);
  if (read.author) console.log(`  author: ${read.author}`);
  if (read.publishedAt) console.log(`  date: ${read.publishedAt}`);
  if (read.tags.length) console.log(`  tags: ${read.tags.join(", ")}`);
  if (read.images.length) console.log(`  images: ${read.images.length}`);
  if (read.reason) console.log(`  ${read.reason}`);
}

function printCollect(view: CollectView, json: boolean): void {
  if (json) {
    console.log(JSON.stringify(view, null, 2));
    return;
  }
  if (view.needsSelection) {
    console.log("This message carries more than one X post, so nothing was read or saved.");
    for (const [index, share] of view.shares.entries()) console.log(`  ${index + 1}. ${share.kind}  ${share.url}`);
    console.log("\nChoose with: vic social collect \"…\" --pick <n>");
    return;
  }
  if (!view.shares.length) {
    console.log("No X post or Xiaohongshu link in that message.");
    return;
  }
  for (const row of view.results) {
    const at = `  ${row.index}. ${row.kind}`;
    if (row.saved && row.item) {
      const how = row.created ? "saved" : "already saved; merged";
      console.log(`${at} ${how} ${row.item.id}  ${row.item.title ?? row.item.url}`);
      console.log(`     ${row.item.url}`);
      if (row.item.authors?.length) console.log(`     ${row.item.authors.join(", ")}`);
    } else {
      console.log(`${at} not saved: ${row.reason ?? "unknown reason"}`);
    }
    if (row.shared !== row.url) console.log(`     shared as ${row.shared}`);
  }
  const rest = view.shares.length - view.results.length;
  if (rest > 0) console.log(`\n${rest} other link(s) in that message were left alone; see: vic social collect --pick`);
  console.log(`\n${view.saved} saved · ${view.duplicates} duplicate. Run vic library ls to see them.`);
}

export async function socialCommand(argv: string[]): Promise<void> {
  const [command, ...tail] = argv;
  if (!command || command === "help" || command === "--help") {
    console.log(HELP);
    return;
  }
  const { rest, flags } = parse(tail);
  const json = bool(flags.json);
  const tags = str(flags.tag) ? [str(flags.tag)!] : [];
  try {
    if (command === "collect") {
      const text = words(rest);
      if (!text) throw new Error('usage: vic social collect "<pasted message or link>" [--pick 1,2] [--note n] [--tag t]');
      const view = await api<CollectView>("/v1/social", {
        text,
        only: picks(str(flags.pick)),
        ...(str(flags.note) ? { note: str(flags.note) } : {}),
        ...(tags.length ? { tags } : {}),
      });
      printCollect(view, json);
      return;
    }
    if (command === "x" || command === "xhs") {
      const sub = rest[0];
      const args = rest.slice(1);
      if (command === "xhs") {
        if (sub !== "save" && sub !== "read") throw new Error("usage: vic social xhs save|read <link|paste> [--title t] [--note n] [--tag t]");
        const text = words(args);
        if (!text) throw new Error(`usage: vic social xhs ${sub} <link|paste> [--title t] [--note n] [--tag t]`);
        if (sub === "read") {
          const view = await api<XhsHandleView>("/v1/social", {
            text,
            action: "read",
            ...(str(flags.title) ? { title: str(flags.title) } : {}),
            ...(str(flags.note) ? { note: str(flags.note) } : {}),
            ...(tags.length ? { tags } : {}),
          });
          printXhs(view, json);
          if (!view.reads[0]?.read) process.exitCode = 1;
          return;
        }
        // A Xiaohongshu note is saved from the shared link and text; `kinds` keeps a paste that also
        // carries an X link from turning this command into an X read. Save never reads the page.
        const view = await api<CollectView>("/v1/social", {
          text,
          kinds: ["xiaohongshu"],
          ...(str(flags.title) ? { title: str(flags.title) } : {}),
          ...(str(flags.note) ? { note: str(flags.note) } : {}),
          ...(tags.length ? { tags } : {}),
        });
        printCollect(view, json);
        if (!view.saved) process.exitCode = 1;
        return;
      }
      if (sub === "read") {
        if (!args[0]) throw new Error("usage: vic social x read <link|id>");
        const { post } = await api<{ post: XPostView }>("/v1/market/x", { type: "read", ref: args[0] });
        if (json) {
          console.log(JSON.stringify(post, null, 2));
          return;
        }
        console.log(`@${post.author.username} (${post.author.name})${post.createdAt ? ` · ${post.createdAt}` : ""}`);
        console.log(`  ${post.url}`);
        console.log(`\n${post.text}`);
        console.log("\nnothing was saved. save it with: vic social x save " + post.url);
        return;
      }
      if (sub === "save") {
        if (!args[0]) throw new Error("usage: vic social x save <link|id> [--note n] [--tag t]");
        const result = await api<SavedResponse>("/v1/market/x", {
          type: "save",
          ref: args[0],
          ...(str(flags.note) ? { note: str(flags.note) } : {}),
          ...(tags.length ? { tags } : {}),
        });
        if (json) {
          console.log(JSON.stringify(result, null, 2));
          return;
        }
        printSaved(result);
        return;
      }
      if (sub === "timeline") {
        const limit = Number(str(flags.limit) ?? 10) || 10;
        const { posts } = await api<{ posts: { id: string; text: string; createdAt: string; url: string }[] }>("/v1/market/x", { type: "timeline", limit });
        if (json) {
          console.log(JSON.stringify(posts, null, 2));
          return;
        }
        if (!posts.length) {
          console.log("No posts on this account yet.");
          return;
        }
        for (const [index, post] of posts.entries()) {
          console.log(`${String(index + 1).padStart(2)}. ${post.createdAt}  ${post.text.replace(/\s+/g, " ").slice(0, 100)}`);
          console.log(`    ${post.url}`);
        }
        console.log("\nSave one you pick with: vic social x save <url>");
        return;
      }
      if (sub === "reply") {
        if (!args[0]) throw new Error('usage: vic social x reply <link|id> --text "…" [--confirm CODE]');
        const text = str(flags.text);
        if (!text) throw new Error('a reply needs --text "…"');
        const confirm = str(flags.confirm);
        if (!confirm) {
          const plan = await api<ReplyPlanView>("/v1/market/x", { type: "reply-plan", ref: args[0], text });
          if (json) {
            console.log(JSON.stringify(plan, null, 2));
            return;
          }
          console.log(`Target  @${plan.target.author.username} (${plan.target.author.name})`);
          console.log(`        ${plan.target.url}`);
          console.log(`        “${plan.target.excerpt}”`);
          console.log(`\nReply (${plan.characters} characters)\n${plan.text}`);
          console.log(`\nNOTHING WAS SENT. ${plan.next}`);
          return;
        }
        const sent = await api<SentReplyView>("/v1/market/x", { type: "reply", ref: args[0], text, confirm });
        if (json) {
          console.log(JSON.stringify(sent, null, 2));
          return;
        }
        console.log(`reply ${sent.id} sent to @${sent.target.author.username}: ${sent.url}`);
        return;
      }
      throw new Error("usage: vic social x read|save|timeline|reply …");
    }
    throw new Error(`unknown social command: ${command}. Run vic social help.`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
