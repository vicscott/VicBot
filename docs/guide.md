# VicBot user guide

## Setup

Install [Bun](https://bun.sh) 1.3 or later. Put the CLIs you use on `PATH` and configure their credentials.

| Harness ID | CLI | Typical use |
|---|---|---|
| `pi` | `pi` | Durable base for persistent sessions, deep work and fallback |
| `codex` | `codex` | Default task execution, planning and reviews |
| `deepseek` | `dsh` | Opt-in exploration and web search with a DeepSeek key |
| `local-chat` | Built in | Text-only exploration through an unmetered local Chat Completions server |
| `openai-compatible` | Built in | Cloud/New API text and research through a loopback OpenAI-compatible proxy |

To opt in to local inference, set `VICBOT_HARNESSES=local-chat`, `VICBOT_LOCAL_CHAT_PORT` and `VICBOT_LOCAL_CHAT_MODEL` before starting the Host. The adapter sends prompts to `http://127.0.0.1:<port>/v1/chat/completions` without credentials, redirects or tools. Use a local server that does not forward requests to a paid service. The adapter cannot enforce upstream spending limits.

For a Cloud Host that calls a New API proxy, set `VICBOT_HARNESSES=openai-compatible`, `VICBOT_MODEL_BASE_URL` (the proxy base, including `/v1`), `VICBOT_MODEL_TOKEN` (an ephemeral, scoped token) and `VICBOT_MODEL_NAME` before starting the Host. The adapter streams `<base>/chat/completions`, reports token usage (and a dollar `usage.cost` when the proxy supplies one), and may call the read-only `web_fetch` and `search_papers` research tools when the run allows web research. It never reads `OPENAI_API_KEY` or another upstream provider key; the proxy is the only model endpoint. Plain HTTP is accepted only for a loopback proxy; a remote endpoint must use HTTPS.

See [harness setup](harness-plugins.md) for credentials and selection rules.

## Choose a model per bot

Open **Settings → Engines and models → Models by bot**. Each of the six bots (host, researcher, coder,
operator, librarian, reviewer) can have its own `provider/model` or bare model id, and **Shared
defaults by model profile** covers the five profiles when a bot has no choice of its own. The
resolution order is: an explicit model on the task, then the bot, then its profile, then the engine
default. Leaving a field blank — or choosing **Use default** — restores inheritance and is exactly
the old behaviour.

The model list comes from the host's Pi `models.json`; typing a `provider/model` is supported when a
model is not listed. Only engines that declare model selection use it: Pi's SDK and CLI paths do, and
an installed plugin may opt in through `capabilities.model`. Other engines keep their own default
and the run record says so instead of pretending the choice applied. The run records
`requestedModel`, `effectiveModel` and the `model` the harness reported as separate facts. Changing
the model of a resumed conversation starts a fresh native session rather than carrying a transcript
that another model produced.

A model choice does not change a budget, the daily cap, a token or a network grant. Associative
recall and KAG relation extraction remain separate opt-ins with their own endpoint/model settings.

KAG relation extraction can optionally use the same local Chat Completions server for cross-sentence
relations that the deterministic extractor cannot see. It is off by default. To opt in, set
`VICBOT_KAG_LLM` to `1` and either provide a full `VICBOT_KAG_LLM_URL` or the `VICBOT_LOCAL_CHAT_PORT`
and `VICBOT_LOCAL_CHAT_MODEL` values already used above. The default is loopback only. An external
endpoint needs the separate `VICBOT_KAG_LLM_REMOTE` opt-in, HTTPS, a token, a dollar cap and explicit
source-kind and scope allowlists; enabling the feature never sends anything by itself. The model only
proposes candidates for review. Limits, validation and the explicit extraction endpoint are described
in [the KAG contract](knowledge-graph.md#optional-model-relation-extraction).

```sh
bun install
bun start            # or: bun src/cli.ts serve
```

Open http://127.0.0.1:7420. VicBot keeps its data in `~/.vicbot/` (`VICBOT_HOME` to change): `vicbot-v1.db`, `memory/`, `sessions/`, `attachments/`, and scratch working dirs under `work/`.

To run it without a checkout, build one executable for this host:

```sh
bun run build        # dist/vicbot (add .exe on Windows)
./dist/vicbot start
./dist/vicbot status
./dist/vicbot stop
```

Templates, first-party harness manifests, domain packs and the web shell are embedded. User harness
plugins still live under `$VICBOT_HOME/harness`. The compiled binary has been smoke-tested on macOS;
see [`docs/daemon.md`](daemon.md#single-file-build).

To keep it running, generate a service definition, or install one after reviewing the printed plan:

```sh
vic service print --platform linux|macos|windows --out <file>
vic service install --yes      # current host; plan is shown first
vic service status             # installed, running, stopped or unknown
vic service uninstall --yes    # removes only the generated definition
vic doctor                     # read-only preflight; --json for machines
```

`print` and `--out` register nothing. `install --yes` writes the definition with mode `0600` and calls this host's user-level manager. `uninstall --yes` never deletes `$VICBOT_HOME`. See [`docs/daemon.md`](daemon.md).

The daemon takes an exclusive lock on its data directory (a second one exits 2), drains on SIGTERM, and recovers interrupted tasks on restart. Run `vic doctor` for a read-only preflight of the daemon, authentication, harness mapping, data directory, lock, event log and service file; `--json` gives the same report to a script. See [`docs/doctor.md`](doctor.md) and [`docs/daemon.md`](daemon.md).

For Telegram, create a bot with @BotFather, message it `/id`, then start with the token and that chat id. Only those private chats are served; long polling needs no public URL:

```sh
VICBOT_TELEGRAM_TOKEN=123456:ABC... VICBOT_TELEGRAM_CHATS=123456789 bun start
```

`vic service print` and `vic service install` bake these variables into the service file when they are set, so regenerate it after changing them; the file then contains the token, so keep it private.

For voice, set `VICBOT_ASR_URL` (and optionally `VICBOT_ASR_API_KEY`, `VICBOT_ASR_MODEL` and
`VICBOT_ASR_LANGUAGE`) before starting. OpenAI's endpoint is used automatically when only
`OPENAI_API_KEY` is set. The service generator preserves these settings; the browser microphone
needs HTTPS or localhost. See [`docs/voice.md`](voice.md).

For WeChat, configure the Official Account's server URL to your public HTTPS host and path, then set `VICBOT_WECHAT_TOKEN`, `VICBOT_WECHAT_AES_KEY`, `VICBOT_WECHAT_APP_ID` and `VICBOT_WECHAT_PUBLIC_HOST`; the callback listener defaults to `127.0.0.1:7421` and must be reached only through your own proxy. Set `VICBOT_WECHAT_OPENIDS` from the id the bridge replies with, and optionally `VICBOT_WECHAT_APP_SECRET` for delayed replies and final reports on an account that Tencent permits to use the customer-service API. A personal-subject account cannot use that API; its report stays in VicBot. `VICBOT_WECHAT_REQUIRE_SAFE=1` rejects plaintext pushes; `VICBOT_WECHAT_READ_ARTICLES=1` enables automatic article-page reads (off by default); `VICBOT_WECHAT_CHAT=1` enables general conversation. See [`docs/wechat.md`](wechat.md).

For WeChat Customer Service, follow the [setup and pairing guide](wecom-kf.md).

The native Android and iPhone apps can also receive WeChat exports, links, and files through the
phone's share menu. See [`docs/mobile-sharing.md`](mobile-sharing.md) for the share flow and
iOS signing requirements.

On first launch the mobile app offers **Direct** and **Relay**. For Direct, configure a username
and password under **Devices → Direct connection account**, start the daemon on a reachable LAN
interface (`VICBOT_HOST`), and enter the host IP and port on the phone. For Relay, enable the
[Tencent Cloud tunnel](../deploy/tencent/README.md#mobile-relay) and use a **Devices** pairing link or
QR code. Pairing is finished in the app.

For Outlook, register a public-client Entra app with delegated Graph mail and calendar permissions, set `VICBOT_OUTLOOK_CLIENT_ID`, then run `vic outlook login`. The loopback daemon does not need a callback route. See [`docs/outlook.md`](outlook.md).

Missing harnesses degrade instead of breaking: when only pi is installed, everything runs on pi and reviews run in a fresh pi session. When none is installed, tasks wait in "needs route" and say why.

## Connecting a plugin

Open **Settings → Plugin marketplace**, install the plugin, then open it. Where a sign-in link is available, scan the QR code or choose **Open on this device**. Keep VicBot open until the provider confirms the connection.

| Plugin | What the user does | One-time host setup |
|---|---|---|
| WeChat Customer Service | Open the pairing code and scan it in WeChat. Open the service chat. | Configure the service account, callback and API access. |
| Telegram | Open the bot link or scan the code, then press Start in the private chat. | Connect the bot from BotFather. |
| X | Approve access in X. For a loopback callback, use the computer running VicBot. | Register the matching OAuth callback and client ID under administrator settings. |
| Outlook | Open Microsoft sign-in and enter the code shown in VicBot. | Configure the Microsoft application once. |
| Agent Mail | Use WeChat to connect a separate Tencent Agent Mail address. | Install the mail plugin and its provider integration. |
| QQ Mail, Gmail and other IMAP mailboxes | Expand the manual mailbox section and enter the mailbox address and provider authorization code or app password. | Custom servers may require host settings. |
| Xiaohongshu | Share a link and the text you want to keep; the bookmark works with no account. | No account connection is required for the bookmark. Reading a page needs the Xiaohongshu reader plugin. |

What happens when a shared article, page, PDF or note arrives is one setting: **Settings → General → Content reading**. The default keeps each channel's existing choice; an override can read automatically, only on request, or not at all. See [content-policy.md](content-policy.md).

Installed plugins are also listed in a read-only capability catalogue. `vic plugins list` shows the
install/configure/connect state and queryable sources, `vic plugins resolve "<text>"` matches an
ordinary request, and `vic plugins run` reaches only bounded read actions. Web, WeChat, Telegram and
the other entry points share the same catalogue, so the person can ask “现在 telegram 频道里有哪些商品”
without learning a command. See [plugin-capabilities.md](plugin-capabilities.md).

## Saving shared sources

| Where the source arrived | How to save it |
|---|---|
| [WeChat Customer Service](wecom-kf.md) | Pair with a QR code and paste an official account article URL into the service chat. Forward a card if your WeChat client offers that destination. |
| [Telegram](telegram.md) | Send the bot just the links. A message with commentary stays in the conversation. |
| [Mail](mail.md) | Run `vic mail save-links <account> <uid>` to collect supported links from a selected message. The message keeps its unread state by default. |
| [X](social.md) | Run `vic social x save <url>` to read a post through a connected X account and keep its author and original link. |
| [Xiaohongshu](xiaohongshu.md) | `vic social xhs save` bookmarks the shared text and canonical link; `vic social xhs read` also asks the independent reader for the page. A login wall or failure keeps the bookmark and says the page was not read. |

## Using it

Type in the host chat. The router picks a route (explore, build or operate), an effort (quick, standard or deep) and a shape:

- `@codex …` (or `@pi`, `@deepseek`) designates a harness. A designated task never escalates.
- "break it down", "in parallel" or "split this into" starts an orchestrated task: a chair run plans up to 6 parts with dependencies, the parts run, and the parent is verified as a whole.
- When the router is unsure, a card asks you where the task should go.

Click a task to see its timeline, runs (harness, template hash, cache hit), checks, contract and notes. Edit the contract to add checks: `cmd`, `test`, `file`, `citations`, `retrieval`, `support`, `judge` or `human`.

What happens on its own:

- A pass with named artifacts must change at least one of them.
- A check gets one rework. A second failure, an overflow verdict, or the loop guard tripping twice escalates the task once to a chair.
- An exhausted budget blocks the task with a card to extend it. It never escalates. The dollar ceiling is enforced during the run, not only at admission.
- A review or support check that cannot run blocks the task for a person; a review without a verdict, or support output that is missing or malformed, is a failed check, not a pass.
- Memory a passing answer asks to keep is written only after the task is done. Approval writes the last accepted verdict's memory; rework, block and failure write none. An explicit “记住…” saves your own words immediately as person-authored memory.
- Handoffs carry a brief to another route, go at most 2 hops, never revisit a route, and never raise trust.
- Trust starts at read for explore and workspace for build and operate. Only you can raise it, and full trust needs a full-scope device. `cmd`/`test` checks run commands on the host, and `retrieval`/`support` checks fetch from it, so only a full-scope device can set them.

## CLI

```
vic serve | doctor [--json] [--out file] | run <text> [--route r --effort e --cwd d --wait] | say <text> [--task id --new --interrupt]
vic reframe <message id> new|<task>
vic ls | show <id> | handoff <id> [--json] | sources <id> | citations <id> | export <id> [--out file] [--format md|json|html|bibtex|ris] | cancel <id>
vic snapshots <id> [--run id] [--json] | restore <id> --run id --preview
                                     captures and their observed changes; restore preview never writes
vic watch ls | add <question> --daily|--weekly [--at 09:00] [--weekday mon] [--telegram] | sources <id> | pause|resume|telegram <id> on|off | rm <id>
vic library find <DOI|title|author|topic|keywords|URL> [--add N] | ls [query] [--tag tag] | add <url> [--title t] [--note n] [--tag tag] [--task id] | rm|check <id> | export [--format bibtex|ris] [--out file]
vic paper "<forwarded post>" [--cwd dir] [--effort e] [--save-only] [--read]
                                     save a paper from a post and recall related records and notes; --read opts into one WeChat page fetch
vic outlook status|login|logout | mail list|read|send ... | calendar list|add ...
                                     Microsoft 365 mail and calendar; see: vic outlook help
vicbot wecom-kf pair|status|unbind    pair or disconnect WeChat Customer Service
vic market [ls] [query] [--discipline d] | show|install|rm|enable|disable <id> | check <dir|pack.json> | dirs
vic route <text> | cards | answer <card> [option] [--text t]
vic pair [--scope full|standard|notify] | harness list | harness init <dir> [--id id] [--name name] [--lang bun|python] | harness check <dir|id> [--no-run] [--timeout ms] [--json] | harness reload | harness disable|enable <id> | templates [reseed <role>] | profile [text] | keeper
```

To start a new template generation on purpose, edit `templates/<role>.md` and raise its `generation:`. The server freezes it on the next start and retires the older versions. Editing a file without raising the generation only prints a warning.

Run `bun link` to get `vic` on your PATH. The CLI talks to `/v1`; point it at another machine with `VICBOT_URL` and `VICBOT_TOKEN`.

## Other devices

The server binds to 127.0.0.1. The browser and CLI on that machine are trusted automatically. To reach it from your phone or laptop, run it on a private network (for example, Tailscale) and never on the public internet:

```sh
VICBOT_HOST=100.x.y.z VICBOT_ALLOWED_HOSTS=vicbot.your-tailnet.ts.net:7420 bun start
vic pair --scope standard     # one-time code, valid 5 minutes
```

On the host, open **Devices**, choose the scope and press **New pairing code**. The dialog shows the
reachable address, a phone-facing pairing link and a QR code; scan it with the phone, or open the link.
The code is single-use and expires in five minutes. If the host only listens on `127.0.0.1`, the dialog
says so instead of showing a QR that cannot work; start the daemon on a LAN/Tailscale address or set
`VICBOT_PUBLIC_URL` to the HTTPS proxy origin. Tokens are stored hashed; revoke devices from the same dialog. Over HTTPS — for example `tailscale serve --bg 7420` or a local Caddy/nginx proxy, with that host added to `VICBOT_ALLOWED_HOSTS` — the page can be installed as an app and caches its shell for offline opening. Plain `http://100.x.y.z:7420` is a browser client only: service workers require a secure context ([`docs/pwa.md`](pwa.md)). Telegram (above) needs no pairing code: its numeric chat allowlist is the authorisation, and it never gets full scope.

Scopes:

- **full**: everything.
- **standard**: everything except pairing devices and full trust.
- **notify**: read, and answer questions.

Cards are first-answer-wins across devices.

## API contract

Every client — the web shell, the CLI, Telegram, the WeChat Official Account bridge, WeChat Customer Service and a native app — uses the same `/v1` API. The daemon serves an OpenAPI 3.1 document at `GET /v1/openapi.json`. That route is open because it contains route shapes, not conversation data; it is generated from the live route table, and contract tests fail if a served route, its scope, a `$ref` or an example drifts from the document.

[`docs/api.md`](api.md) covers pairing, the three scopes, error envelopes, SSE reconnect semantics, pagination caps and the additive compatibility rule. Generate TypeScript types with the standard toolchain:

```sh
curl -fsS http://127.0.0.1:7420/v1/openapi.json -o vicbot-openapi.json
bunx openapi-typescript vicbot-openapi.json -o vicbot-api.d.ts
```

## Adding a harness

The quickest start is `vic harness init ./my-plugin`, then `vic harness check ./my-plugin` and `vic harness add ./my-plugin --yes`. It writes a starter manifest, stdio plugin and README, never overwrites an existing destination, and does not run the plugin. The default starter is Bun/TypeScript; add `--lang python` for a standard-library Python 3 starter and edit `entry.cmd` if your interpreter is not `python3` (`python` on Windows). The starter returns a fixed reply and files no verdict, so implement the turn before relying on it.

Third-party harnesses are stdio plugins: put a manifest and its program in `~/.vicbot/harness/<name>/` and run `vic harness reload` (or restart the daemon). A `stdio` entry runs any program that speaks the JSON-lines protocol (`hello` → `ready`, `turn` → `text`/`tool`/`usage`/`done`); relative command paths resolve against the manifest's own directory. `in-process` entries are reserved for the built-in adapters (pi, codex, deepseek, null, local-chat, openai-compatible and the optional omp adapter). `serves` rules and `rank` decide which requests a harness takes.

Plugins hot-plug while the daemon runs. The daemon watches `~/.vicbot/harness/` and, about 1.5 seconds after a change, reloads only what changed: unchanged plugins keep their adapter and probe result, deleted or edited ones are unloaded, and running tasks finish on the adapter they started with (new selections fail over). A plugin is loaded only in a form you allowed: `vic harness add --yes`, `vic harness reload` and a daemon start allow what they load, and a plugin that appears or is edited by hand opens a card ("Load it" needs a full-scope device; "Ignore" is remembered until the plugin changes). `vic harness disable <id>` and `vic harness enable <id>` stop and resume loading any harness, built-ins included. Decisions are kept in `~/.vicbot/harness-state.json`, outside the plugin folder, so a plugin cannot allow itself.

The protocol, every manifest field, trust rules and a conformance checklist are in [`docs/harness-plugins.md`](harness-plugins.md); a working plugin is in `examples/harness-echo/`. Reload rebuilds the registry off to the side and publishes it atomically: concurrent reloads serialize, a build error keeps the old registry, and running tasks keep the adapter they started with. It needs a full-scope device because it re-probes plugin code; `vic harness reload` calls the route. Before installing, run `vic harness check <dir>` (or an installed id): it validates the manifest, refuses in-process entries, probes the command, then drives one synthetic stdio turn in a temporary directory with a strict protocol reader — `ready` with a session before any output, a non-empty answer chunk (`text` or `done.text`), an explicit `done`, protocol-only stdout and no `error` before `done`, and exit code 0 after stdin closes. `--timeout` bounds the turn through `done`; the probe has its own fixed bound. The check executes the plugin as you, with your credentials, and is not a sandbox; its read-only policy is advisory. `--no-run` stops after the probe.

## Development

```sh
bun test          # the whole flow runs against the null harness (zero capabilities)
bun run typecheck

# Re-runnable 62-turn bioinformatics acceptance (controlled engines, no network)
bun run eval:bioinfo            # all cases, including holdout
bun run eval:bioinfo:dev        # development split only
bun run eval:bioinfo:pi         # real pi engine, development split
```

The eval harness and its hard criteria are described in
[`evals/bioinfo/README.md`](../evals/bioinfo/README.md).

Notes:

- Restart the daemon after updating the code. It keeps its server modules in memory while the page bundle is rebuilt from disk, so a page can be newer than the server that answers it. The client fills in missing board lists and shows a restart hint instead of a blank panel, but features that need new server routes still need the restart.
- The pi adapter has no sandbox. It limits tools for read access and relies on the tool list and working root for workspace access. Codex and DeepSeek declare sandbox modes in their manifests.
- Add `.vicbot/` to the `.gitignore` of repos you point VicBot at; verdict files are written there.

## Telemetry

VicBot can send one anonymous usage summary a day: version, OS and CPU type, paired-device counts, which built-in agents and models ran, and run and task outcome counts. It never sends message text, prompts, titles, file paths, device names, third-party plugin ids or keys, and the collector keeps the country, not the IP address. Nothing is sent until you agree on the first-start card or with `vic telemetry on`; `vic telemetry preview` prints the exact next report, `vic telemetry off` stops it, and `DO_NOT_TRACK=1` or `VICBOT_TELEMETRY=0` overrides any answer. The collector is a small Cloudflare Worker in [`telemetry/`](../telemetry/README.md); `VICBOT_TELEMETRY_URL` points a daemon at another one. Extension points for hosted editions (auth providers, a telemetry sink, the event bus) are described in [`docs/extending.md`](extending.md).

## License

[Functional Source License 1.1, MIT Future License](../LICENSE) (FSL-1.1-MIT). You may use, modify and redistribute VicBot for any purpose except a competing commercial product or service; each release becomes MIT two years after it is published. Versions published before this change remain under MIT. Contributions require the [CLA](../CLA.md); see [`CONTRIBUTING.md`](../CONTRIBUTING.md).
