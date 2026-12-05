#!/usr/bin/env bun
/**
 * The harness-facing browser client. It is deliberately tiny and imports nothing from the daemon:
 * the grant token and the URL arrive in the environment of the run, and the daemon owns the browser.
 *
 *   browser-cli open https://example.com
 *   browser-cli snapshot
 *   browser-cli click e12
 *   browser-cli fill e3 user@example.com
 *   browser-cli press Enter
 *   browser-cli wait 2000 "Signed in"
 *   browser-cli handoff mfa
 *   browser-cli screenshot after-signin
 *   browser-cli close
 */

export async function runBrowserCli(argvInput: string[]): Promise<void> {
const base = process.env.VICBOT_BROWSER_URL;
const token = process.env.VICBOT_BROWSER_TOKEN;
const argv = argvInput;
const asJson = argv.includes("--json");
const args = argv.filter((arg) => arg !== "--json");
const action = args.shift() ?? "";

const USAGE = `usage: browser-cli <command> [args]

  open <url>                 navigate (relative paths resolve against the current page)
  snapshot                   page text and interactive elements with refs
  click <ref>                click an element from the latest snapshot
  fill <ref> <text>          replace an input's value
  select <ref> <value>       choose an option by value or label
  press <key> [ref]          press a key on the page or on an element
  wait <ms> [text]           wait, or wait until the text appears
  back | reload
  handoff <reason>           pause agent actions for a person in a visible browser
                             reason: sign-in | mfa | consent | captcha | review | other
  screenshot [name] [--full]
  switch <index>             change the active page (see status)
  status | close | reset
  --json                     print the daemon's whole result`;

if (!action || action === "help") {
  console.log(USAGE);
  process.exit(action ? 0 : 2);
}
if (!base || !token) {
  console.error("browser: this task has no browser grant (VICBOT_BROWSER_URL and VICBOT_BROWSER_TOKEN are unset).");
  process.exit(2);
}

function missing(command: string, example: string): never {
  console.error(`browser: ${command} needs ${example}\n\n${USAGE}`);
  process.exit(2);
}

function payload(): Record<string, unknown> {
  switch (action) {
    case "open":
      return { url: args[0] ?? missing("open", "a URL") };
    case "click":
      return { ref: args[0] ?? missing("click", "a ref such as e12") };
    case "fill": {
      const ref = args.shift() ?? missing("fill", "a ref and text");
      if (!args.length) missing("fill", "text after the ref");
      return { ref, text: args.join(" ") };
    }
    case "select": {
      const ref = args.shift() ?? missing("select", "a ref and a value");
      const value = args.join(" ");
      if (!value) missing("select", "a value after the ref");
      return { ref, value };
    }
    case "press": {
      const key = args[0] ?? missing("press", "a key such as Enter");
      return args[1] ? { key, ref: args[1] } : { key };
    }
    case "wait": {
      const ms = Number(args[0]);
      if (!Number.isFinite(ms)) missing("wait", "milliseconds");
      const text = args.slice(1).join(" ");
      return text ? { ms, text } : { ms };
    }
    case "screenshot": {
      const name = args.find((arg) => arg !== "--full");
      return name ? { name, fullPage: args.includes("--full") } : { fullPage: args.includes("--full") };
    }
    case "switch": {
      const index = Number(args[0]);
      if (!Number.isInteger(index)) missing("switch", "a page index from status");
      return { index };
    }
    case "handoff":
      return args[0] ? { reason: args[0] } : {};
    case "snapshot":
    case "back":
    case "reload":
    case "status":
    case "close":
    case "reset":
      return {};
    default:
      console.error(`browser: unknown command ${action}\n\n${USAGE}`);
      process.exit(2);
  }
}

let response: Response;
try {
  response = await fetch(`${base.replace(/\/$/, "")}/${action}`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-vicbot-browser": token },
    body: JSON.stringify(payload()),
    signal: AbortSignal.timeout(120_000),
  });
} catch (err) {
  console.error(`browser: cannot reach the daemon at ${base}: ${(err as Error).message}`);
  process.exit(1);
}

const raw = await response.text();
let data: Record<string, unknown>;
try {
  data = JSON.parse(raw) as Record<string, unknown>;
} catch {
  data = { error: raw.slice(0, 500) || response.statusText };
}
if (!response.ok) {
  console.error(`browser: ${String(data.error ?? response.statusText)}`);
  process.exit(1);
}
console.log(asJson ? JSON.stringify(data, null, 2) : typeof data.text === "string" ? data.text : JSON.stringify(data));
}

if (import.meta.main) await runBrowserCli(process.argv.slice(2));
