import { lstatSync, mkdirSync, rmdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

/**
 * Creates a starter stdio plugin directory. It writes new files only: an existing destination is
 * refused without being inspected further, and there is no force or overwrite mode. Nothing here
 * runs the plugin; conformance is a separate `vic harness check`.
 */

export type HarnessScaffoldLang = "bun" | "python";

export interface HarnessScaffoldOptions {
  id?: string;
  name?: string;
  /** Starter runtime. The default is Bun/TypeScript; Python uses only the standard library. */
  lang?: HarnessScaffoldLang;
}

export interface HarnessScaffoldResult {
  destination: string;
  id: string;
  name: string;
  files: string[];
}

/** A small seam for failure tests; the CLI always uses the real filesystem. */
export interface HarnessScaffoldFs {
  lstat(path: string): unknown;
  stat(path: string): { isDirectory(): boolean };
  mkdir(path: string): void;
  write(path: string, contents: string): void;
  unlink(path: string): void;
  rmdir(path: string): void;
}

const NODE_FS: HarnessScaffoldFs = {
  lstat: (path) => lstatSync(path),
  stat: (path) => statSync(path),
  mkdir: (path) => mkdirSync(path),
  write: (path, contents) => writeFileSync(path, contents, { encoding: "utf8", flag: "wx", mode: 0o644 }),
  unlink: (path) => unlinkSync(path),
  rmdir: (path) => rmdirSync(path),
};

const ID = /^[a-z0-9][a-z0-9-]{0,31}$/;
const MAX_NAME = 120;
const BUN_FILES = ["harness.json", "main.ts", "README.md"] as const;
const PYTHON_FILES = ["harness.json", "main.py", "README.md"] as const;

/** lstat so a broken symlink still counts as an existing destination. */
function exists(path: string, fs: HarnessScaffoldFs): boolean {
  try {
    fs.lstat(path);
    return true;
  } catch {
    return false;
  }
}

function fail(message: string): never {
  throw new Error(message);
}

function cleanName(raw: string): string {
  const name = raw.trim();
  if (!name) fail("name must not be empty");
  if (name.length > MAX_NAME) fail(`name must be at most ${MAX_NAME} characters`);
  if (/[\u0000-\u001f\u007f]/.test(name)) fail("name must not contain control characters");
  return name;
}

function mainSource(id: string): string {
  return String.raw`#!/usr/bin/env bun
/**
 * VicBot stdio harness scaffold.
 *
 * Replace the TODO sections with real work. The protocol is documented in
 * docs/harness-plugins.md in the VicBot repository. stdout is protocol-only; log to stderr.
 */
import { createInterface } from "node:readline";

const ID = ${JSON.stringify(id)};
const VERSION = "0.1.0";

if (process.argv.includes("--version")) {
  console.log(ID + " " + VERSION);
  process.exit(0);
}

const write = (message: unknown): void => {
  process.stdout.write(JSON.stringify(message) + "\n");
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

for await (const line of createInterface({ input: process.stdin, terminal: false })) {
  let message: unknown;
  try {
    message = JSON.parse(line);
  } catch {
    continue; // Not a protocol message.
  }
  if (!isRecord(message)) continue; // null, scalars and arrays are not messages.

  if (message.t === "hello") {
    write({ t: "ready", session: ID + "-" + process.pid });
  } else if (message.t === "turn") {
    if (typeof message.prompt !== "string") {
      write({ t: "error", message: "turn prompt must be a string" });
      continue;
    }
    // TODO: do the real work. The prompt, tools and policy are on message.
    const first = message.prompt.replace(/\s+/g, " ").trim().slice(0, 120);
    write({ t: "thinking", d: "scaffold harness received the turn" });
    write({ t: "text", d: "Scaffold received: " + first });
    // TODO: report real usage. This zero matches the fixed stub, not work added later.
    write({ t: "usage", in: message.prompt.length, out: 0, cacheRead: 0, cost: 0 });
    // TODO: report the actual result. This starter files no verdict, so a task that uses it
    // ends no-verdict instead of passing without evidence. A real harness must file one.
    write({ t: "done", text: "" });
  }
  // Unknown message types and fields are ignored: protocol 1.x minors may add them.
}
`;
}

function pythonSource(id: string): string {
  return String.raw`#!/usr/bin/env python3
"""
VicBot stdio harness scaffold.

Replace the TODO sections with real work. The protocol is documented in
docs/harness-plugins.md in the VicBot repository. stdout is protocol-only; log to stderr.
"""
import json
import os
import sys

ID = ${JSON.stringify(id)}
VERSION = "0.1.0"

# The daemon pipes stdin/stdout; use UTF-8 and do not rely on the host's locale.
for stream in (sys.stdin, sys.stdout):
    if hasattr(stream, "reconfigure"):
        stream.reconfigure(encoding="utf-8")

if "--version" in sys.argv[1:]:
    print(f"{ID} {VERSION}")
    sys.exit(0)


def write(message):
    # Flush every line: stdout is block-buffered when the daemon pipes it.
    print(json.dumps(message), flush=True)


while True:
    line = sys.stdin.readline()
    if not line:
        break
    try:
        message = json.loads(line)
    except json.JSONDecodeError:
        continue  # Not a protocol message.
    if not isinstance(message, dict):
        continue  # null, scalars and arrays are not messages.

    kind = message.get("t")
    if kind == "hello":
        write({"t": "ready", "session": f"{ID}-{os.getpid()}"})
    elif kind == "turn":
        prompt = message.get("prompt")
        if not isinstance(prompt, str):
            write({"t": "error", "message": "turn prompt must be a string"})
            continue
        # TODO: do the real work. The prompt, tools and policy are on message.
        first = " ".join(prompt.split())[:120]
        write({"t": "thinking", "d": "scaffold harness received the turn"})
        write({"t": "text", "d": "Scaffold received: " + first})
        # TODO: report real usage. This zero matches the fixed stub, not work added later.
        write({"t": "usage", "in": len(prompt), "out": 0, "cacheRead": 0, "cost": 0})
        # TODO: report the actual result. This starter files no verdict, so a task that uses it
        # ends no-verdict instead of passing without evidence. A real harness must file one.
        write({"t": "done", "text": ""})
    # Unknown message types and fields are ignored: protocol 1.x minors may add them.
`;
}

/** Quote a path for the copy-paste commands in the generated README. */
function shellArg(value: string): string {
  return /^[A-Za-z0-9_./-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;
}

function readme(name: string, destination: string, id: string, lang: HarnessScaffoldLang, python: string): string {
  const source = lang === "python" ? "main.py" : "main.ts";
  const runtime =
    lang === "python"
      ? `## Runtime

This starter needs Python 3 on PATH and uses only the standard library. The manifest runs \`${python}\`
because that is what this host's scaffold chose. If your interpreter is named \`python\`, \`py -3\` or
something else, edit \`entry.cmd\` in \`harness.json\`; VicBot runs the command as written and does not
install Python.

`
      : "";
  return `# ${name}

A starter VicBot harness plugin. It speaks the stdio JSON-lines protocol and is intentionally
incomplete: it answers every turn with a fixed message, files no verdict, and declares itself free.

The stub reports zero usage and declares \`cost: "free"\`. That is truthful only for the fixed reply.
If you add a paid model or service, update the manifest and report real usage; otherwise spend is
under-reported.

## Try it

    vic harness check ${shellArg(destination)}

This runs the plugin's probe, malformed-input fixtures and one strict wire turn. Passing proves the
transport shape, not that the plugin does real work.

${runtime}## Install

    vic harness add ${shellArg(destination)} --yes
    vic harness reload

Use \`@${id}\` to designate it for a task, or edit \`routes\` and \`rank\` in \`harness.json\`. The
protocol and manifest reference:
https://github.com/vicscott/VicBot/blob/main/docs/harness-plugins.md

## Before using it for real work

- Implement the \`turn\` handler in \`${source}\`; replace the fixed reply.
- File a verdict (\`.vicbot/verdict.json\` or a \`<verdict>...</verdict>\` in the answer). Without one,
  the task ends no-verdict and fails closed.
- Set \`cost\` in \`harness.json\` truthfully if your implementation calls a paid model or service.
- Keep stdout protocol-only; log to stderr.
- Plugins run as the daemon user with no sandbox. Only install code you trust.
`;
}

function manifestSource(id: string, name: string, lang: HarnessScaffoldLang, python: string): string {
  return `${JSON.stringify(
    {
      id,
      name,
      protocol: "1.3",
      entry: { kind: "stdio", cmd: lang === "python" ? [python, "./main.py"] : ["bun", "run", "./main.ts"] },
      probe: ["--version"],
      capabilities: { system: "preamble", web: false },
      routes: ["explore", "build", "operate"],
      serves: [],
      roles: ["worker"],
      rank: 900,
      cost: "free",
    },
    null,
    2,
  )}\n`;
}

/**
 * Create `harness.json`, a language starter (`main.ts` or `main.py`) and `README.md` under a
 * destination that does not exist yet. The parent must exist, so a typo cannot silently create a deep
 * tree. On a write failure only the files this call created are removed, and the directory is removed
 * only if it is empty.
 */
export function scaffoldHarness(
  target: string,
  options: HarnessScaffoldOptions = {},
  filesystem: HarnessScaffoldFs = NODE_FS,
): HarnessScaffoldResult {
  if (!target || !target.trim()) fail("a destination directory is required");
  const destination = resolve(target);
  const parent = dirname(destination);

  let parentStat: { isDirectory(): boolean };
  try {
    parentStat = filesystem.stat(parent);
  } catch {
    fail(`parent directory ${parent} does not exist; create it first`);
  }
  if (!parentStat.isDirectory()) fail(`parent ${parent} is not a directory`);
  if (exists(destination, filesystem)) fail(`${destination} already exists; choose a new directory`);

  const id = options.id ?? basename(destination);
  if (!ID.test(id)) fail(`id "${id}" must be lowercase [a-z0-9-], start with a letter or digit and be at most 32 characters; pass --id`);
  const name = cleanName(options.name ?? id);
  const lang = options.lang ?? "bun";
  if (lang !== "bun" && lang !== "python") fail('lang must be "bun" or "python"');
  const python = process.platform === "win32" ? "python" : "python3";
  const files: string[] = [...(lang === "python" ? PYTHON_FILES : BUN_FILES)];

  try {
    filesystem.mkdir(destination);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "EEXIST") fail(`${destination} already exists; choose a new directory`);
    fail(`could not create ${destination}: ${(err as Error).message}`);
  }

  const created: string[] = [];
  try {
    const contents: Record<string, string> = {
      "harness.json": manifestSource(id, name, lang, python),
      [lang === "python" ? "main.py" : "main.ts"]: lang === "python" ? pythonSource(id) : mainSource(id),
      "README.md": readme(name, destination, id, lang, python),
    };
    for (const file of files) {
      const path = join(destination, file);
      filesystem.write(path, contents[file]!);
      created.push(path);
    }
  } catch (err) {
    for (const path of created) {
      try {
        filesystem.unlink(path);
      } catch {
        // Leave anything that could not be removed for inspection.
      }
    }
    try {
      filesystem.rmdir(destination);
    } catch {
      // Not empty (a concurrent writer) or already gone; do not guess at its contents.
    }
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "EEXIST") {
      fail(`could not write the scaffold: ${(err as NodeJS.ErrnoException).path ?? "a file"} already exists; another process may be writing in ${destination}, so it was left in place`);
    }
    fail(`could not write the scaffold: ${(err as Error).message}`);
  }

  return { destination, id, name, files };
}
