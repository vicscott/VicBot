# VicBot

A personal memory assistant for researchers, helping you remember what you did, why you decided it,
and where to continue next. You talk to one host that is always ready; the work runs in the
background on coding-agent CLIs, gets checked by a reviewer, and comes back as a short report.
Research and life capabilities reuse the same memory, conversations, timers and checks. Research
answers keep an observed-source ledger, show which claim sentences cite which URLs, can optionally
ask a reviewer whether cited pages support their claims, and export an evidence bundle.

- **Always ready.** The composer is never disabled and no message is rejected. A message to a busy task is queued as a note for its next turn (you can withdraw it); tick "stop and redirect" to interrupt. "status" is answered from the store, without a model call.
- **One Home for everyone.** Home shows every message, yours and VicBot's, grouped under labels for their conversations; the sidebar lists the conversations. The newest 40 messages load first, and **Load older messages** fetches bounded pages without rebuilding the messages already on screen. Just type in Home and VicBot decides where each complete message belongs after you send it. While you type, only strong clues such as a title, filename or quoted message offer a conversation shortcut; ordinary drafts show no guessed percentage. Waiting for the decision shows “Locating conversation” rather than creating and moving a new one. Click “＋ New conversation” when you want to start one yourself: the next message always becomes its own task, and that is where route, effort and working folder can be picked (`vic say --new`, and `vic run` always starts new).
- **Installable on your phone or desktop.** The web client is a PWA: a manifest, icons and a service worker cache the app shell (never `/v1`, task data or tokens), so an installed VicBot opens standalone and still shows its frame offline. Sending without a connection keeps the draft and says it was not sent — nothing is queued silently. Installing needs HTTPS or localhost ([`docs/pwa.md`](docs/pwa.md)).
- **Make it yours, privately.** Appearance offers five built-in backdrops plus a custom image. A chosen image is resized on the device, stored only in that browser's local storage, and never uploaded; dim and blur stay per-browser too.
- **Conversations are framed for you.** An explicit destination, a message sent inside an open conversation, or “New conversation” wins. Otherwise VicBot separates continuing the same work from a new task that cites old material; only a history-dependent question with several plausible conversations asks you to choose. Old conversations remain eligible regardless of age. “thanks”/“好的” is noted without a new run, and “new task: …” always starts fresh. Every placed message shows why it went there, with one-click “Make it a new task” or “Move to #…” to correct it (`vic reframe`).
- **Research questions route themselves.** Question punctuation and interrogative forms across scripts route an explanation/research request to `explore`; an explicit build or operate action still outranks a question. The detector uses grammatical cues rather than subject words. Conversation matching also uses a bounded local lexicon learned from accepted worker and chair turns, so alternate wording can meet without a built-in, field-specific vocabulary.
- **Ideas, not only tasks.** A message that shares an idea ("I think…", "what if…", 我觉得…, 有个想法…) and asks for nothing is not run as work. A new idea gets a short reaction from the quick route (restate, strongest point, biggest risk, one question), is saved to memory, and offers "Explore it", "Build it" or "Just keep it". An idea about a finished conversation is kept for its next turn, with a "Work on it now" button. Detection is a text heuristic with no model call (`src/engine/intent.ts`).
- **It proposes its own next improvement.** When at least three recent tasks fail or block (outside template tuning and self-review), the daily keeper starts one read-only, quick review with that bounded evidence. The review must return a single proposal — title, goal, a checkable done-when, route, effort and why — and the host turns it into a proposal card: **Create**, **Keep as an idea**, or **Dismiss**. Nothing runs before you choose. Create starts a separate root task in its own working folder with a fresh budget and the done-when as a judge check, recorded as `proposal.create`; the same evidence is never reviewed twice and a seven-day cooldown prevents churn. It cannot edit the running install or change memory, trust or budgets by itself ([`docs/self-iteration.md`](docs/self-iteration.md)).
- **Answers at a glance.** A long answer shows its conclusion, how many parts it has and the leading sentence of each part; "Show full answer" opens the rest. The digest is built from the markdown with no model call (`src/digest.ts`). The explore, build and operate templates (new generations) ask workers to open with `**Conclusion:**` and one idea per paragraph or section.
- **Discussion and Board.** The task panel shows a discussion reconstructed from the record (routing, plans, results, reviews, handoffs, questions to you and your notes — not a live transcript) and a board over the whole conversation: the goal, a needs-you queue, a bots-and-parts roster built from task rows and the latest run, parts with their conclusions, agent claims (not evidence), open questions, done-when, latest checks, files, budget and spend. Both are read-only (`GET /v1/tasks/:id/team`). The old Timeline, Runs, Checks, Contract and Notes tabs sit behind "Raw log".
- **One decision queue, in your order.** Every open card and every task waiting on you, across every conversation, in a single dialog: star what matters, move items up or down, answer cards in place, or add a decision of your own and record its outcome. Waiting tasks with no card appear once; taskless keeper cards appear too. Stars and order are your metadata — never sent to a model, a check, a verdict or an evidence bundle — and reordering cannot hide a real bot question: only answering the card or resolving the task removes it. Readable on any paired device, writable on standard, answerable on notify for questions and approvals; the Board's **Needs you** section follows the same order (`GET /v1/decisions`, [`docs/decisions.md`](docs/decisions.md)).
- **Sources you can check.** The Board lists URLs observed in the conversation — mentioned in a tool call, cited in an answer, or reported fetched by a harness through an explicit `source` event — with host, title, tools, first-seen date, and reported access time and span. Reported rows are labeled **unverified**: the ledger records the harness's claim and fetches nothing itself. Export the task's evidence bundle as Markdown, JSON, a self-contained print-ready HTML reading copy, BibTeX or RIS: question, answer, sources with stable URL-derived citation keys, runs, checks with reviewer attribution, declared artifacts and the last verdict. A bibliography omits truncated URLs instead of exporting a citation that cannot resolve, and infers no authors or publication years. Tool logs are summarized, so observed-only provenance and citation coverage remain explicitly unverified ([`docs/evidence.md`](docs/evidence.md)). CLI: `vic sources <id>`, `vic export <id>`.
- **Attach a file, then ask.** PDF, Markdown, text, CSV and JSON files stay under `~/.vicbot/attachments`; text is extracted on this host (PDFs in a killable child process) and indexed with SQLite FTS5. A worker gets a bounded excerpt labelled person-provided and untrusted; reviewers never do, and a file is never a source or evidence. The Files dialog searches names and extracted text; upload and deletion need a standard device, reading does not. No OCR and no network ([`docs/attachments.md`](docs/attachments.md)).
- **Talk instead of type.** A microphone control in the composer records one clip, sends it to an OpenAI-compatible transcription endpoint and inserts the text at the cursor for review. Telegram voice notes use the same endpoint and then follow ordinary message framing. Audio and transcripts are not kept by VicBot; the provider sees the audio. The browser needs HTTPS or localhost, and recordings stop at 10 minutes or the byte cap ([`docs/voice.md`](docs/voice.md)).
- **Find where you said it.** Search conversations and messages on this host: ⌘K / Ctrl-K in the web shell or `vic search`. SQLite FTS5 with the trigram tokenizer is built and maintained locally; a term shorter than three characters (including a two-character Chinese word) falls back to a bounded substring scan and the result says so. Suppressed messages and merged conversations never appear. Opening an older hit loads a bounded window of surrounding messages, so a result outside the newest 300 still opens in its conversation ([`docs/search.md`](docs/search.md)).
- **A real browser, held by the daemon.** Give a conversation a browser and a worker can open pages, read them, click, type and fill forms — through one small command, with cookies kept per task and the task's trust deciding whether it may act or only read. Every action is a tool event in the transcript, browser actions count against the run ceiling, and a navigation lands in the source ledger. Only public http(s) URLs are allowed; localhost, private and metadata addresses are refused. Saved passwords, uploads, downloads and JavaScript evaluation are not available, and the prompt tells the worker to stop at payment, card or password prompts. VicBot prefers [ego lite](https://lite.ego.app) when its `ego-browser` CLI is installed and otherwise drives an installed Chrome, Chromium or Edge; `VICBOT_BROWSER_ENGINE` pins one. ego lite keeps each task in its own Space but shares one browser profile across tasks, while Playwright keeps a fresh profile per task. See [`docs/browser.md`](docs/browser.md).
- **Health at a glance.** The sidebar's **Status** dialog and `vic status` show a read-only operational view of the daemon: version, uptime, runtime and memory, database/WAL/event-log sizes, live counts of tasks, runs, open cards, watches, attachments and saved sources, harness probe and breaker state, and today's spend guard. `GET /v1/system` is open to every paired device. The newest sanitized event-log records are a separate full-scope read (`GET /v1/system/logs`), bounded to 256 KiB and 200 records and redacted again on read; rotated files and OS crash dumps are not served ([`docs/system.md`](docs/system.md)).
- **Spend you can audit.** Usage messages are summed as deltas and validated before they reach the record: a non-numeric, negative, non-finite or implausibly large field stops the run and blocks the task, so malformed data can never lower spend, poison the budget or slip past the dollar ceiling as zero. A harness that reports nothing is marked **unreported** — cost unknown, never shown as free. A harness that reports tokens but no dollars (codex) is **cost unknown**, and the dollar total is a lower bound. Runs from before reporting status existed stay **legacy unknown**. The Board's Spend section, the Spend dialog, `vic usage` and `GET /v1/usage` count each completed run once at its conversation root, include review runs, use the host-local day by run end, and say when running, cost-unknown or older runs are excluded. Nothing is estimated. An optional `VICBOT_DAILY_CAP` is a host-wide guard for unattended work: it stops new runs at today's recorded amount, holds the greater of a run's admitted ceiling and the dollars it reported when cost is unknown, legacy, orphaned or still in flight, refuses new runs if the day scan itself is truncated, clamps every admitted run to the remaining allowance, and resumes queued work at local midnight. It is a budget stop, not a provider bill ([`docs/usage.md`](docs/usage.md)).
- **See what a run changed.** Opt a conversation into workspace snapshots and the daemon captures its working folder before each worker run — bounded, content-addressed, excluding VCS metadata and dependency caches — then rescans afterwards and reports added, deleted and modified paths. An incomplete capture stops the run rather than running unprotected, and the blocking card can retry without snapshots. File contents and hashes stay on the daemon; a read-only restore preview shows how the folder now differs from a capture, and applying a restore is not implemented yet ([`docs/snapshots.md`](docs/snapshots.md)).
- **Saved sources, kept out of the ledger.** The Library is one box: paste a DOI, arXiv link, public URL, title, “title by author”, author or a PubMed-style keyword phrase such as `FOLFIRINOX pancreatic cancer Conroy NEJM` and choose **Find paper**. A DOI or URL resolves as an exact identifier; a title, author or keyword phrase returns at most three ranked candidates for you to confirm. OpenAlex is tried first, then PubMed when it has no usable result; Crossref confirms a DOI record. Nothing is saved until you press **Save**. Saved rows carry a title, note, tags, provenance (seen, cited, or harness-reported and unverified), optional authors/year/venue/DOI, and a retrieval status; saving copies them out of the conversation, so later ledger changes never rewrite them and library edits never change a conversation or its evidence bundle. **Check link** fetches once through the same guarded policy as retrieval and keeps only reachability — never the page and never a claim of support. Typing filters the library locally; lookup by DOI or text is an explicit full-scope action, while a pasted URL works on standard. Export the whole library as BibTeX or RIS (`vic library`, `/v1/library`, [`docs/library.md`](docs/library.md)).
- **A paper inbox for what you read.** Forward a social post that links a paper — arXiv id, DOI or publisher URL — and one action saves it as a durable library row, recalls related saved records and long-term memory notes with the exact reason each matched (same author, shared tag, title mention, shared terms), and optionally starts a briefing. Memory notes are selected through the derived chunk index; a long note is scored on its whole text and its closest chunk, and the briefing quotes that exact chunk with its position. The briefing receives only bounded, exact blocks: the post, the recalled rows with their notes quoted verbatim, and the recalled memory notes; its contract requires quoting those records and labelling the worker's own inspiration as speculation. Recall is local and deterministic and filters generic article/WeChat furniture, so fallback titles do not make unrelated articles recall each other. A social link alone is refused because it does not identify a paper; explicit paper intake fills DOI/arXiv metadata from public catalogs on standard scope. A forwarded `mp.weixin.qq.com` article is not fetched by default: its title, description, commentary and tags are preserved. `/read`, `vic paper --read`, **Read WeChat page**, `read: true` on `/v1/papers`, or `VICBOT_WECHAT_READ_ARTICLES=1` opts into a page read. The reader keeps article metadata separate from academic metadata, extracts numbered evidence, and searches title/keywords/topics for a missing paper; only a strong title match without a competing equally strong candidate is selected automatically, while uncertain candidates remain visible in Library. An article byline is not treated as a paper author. A separate evidence-checked task extracts the research question, conclusions, methods, data, findings, limitations and gaps. **Read article**, `vic library article <id>` and `vic library understand <id>` browse or rerun that reading without fetching again. Share parameters are canonicalized and the existing article row is upgraded instead of duplicated. Use **Paper inbox** in the UI, `vic paper`, `/paper` in Telegram, or the WeChat bridge (`/v1/papers`, [`docs/papers.md`](docs/papers.md), [`docs/telegram.md`](docs/telegram.md), [`docs/wechat.md`](docs/wechat.md)).
- **Read and remember a link.** Send a paper, PDF or WeChat article link in chat and the built-in article-reading capability prepares one reading task, follows the source paper and PDF, and sends a structured brief with the title, conclusion, WeChat commentary, VicBot commentary, data, methods, authors and affiliation. The capability declares its network, Library and memory permissions; the host owns approval, execution, memory commits and delivery. Chat, the board and Library share that brief. The reading is written to long-term memory and marked **Remembered** only after title, DOI and content recall checks pass; a later conversation can ask for the sample or conclusion by title. `只总结` skips long-term memory and `只收藏` only saves. The work order, discussion and four-stage board follow the request language ([`docs/papers.md`](docs/papers.md#read-and-remember-from-chat)).
- **Mail and calendar, from the host.** Connect one Microsoft 365 or Outlook account with delegated Graph permissions and the device-code flow: no client secret, public callback or inbound port. `vic outlook` lists and reads mail, sends plain-text messages, lists a calendar window and creates events; a configured account also gives workers a prompt with the read commands and a clear rule that mail is untrusted and writes need an explicit request. Tokens stay under `VICBOT_HOME` with owner-only permissions, and nothing is polled ([`docs/outlook.md`](docs/outlook.md)).
- **Expertise for your field, not everyone's.** A Market of declarative domain packs: install Single-cell RNA-seq, Brain MRI, Spatial transcriptomics, Genomics or Biostatistics and a matching conversation gets that field's specialist persona, task-matched skills, curated reading and tool links. Packs run no code, never fetch, and cannot change trust, budget, checks or verdicts. Selection is deterministic and pinned per conversation; any paired device can read the market, and a standard device can install, enable or remove a pack (`vic market`, `/v1/market`, [`docs/market.md`](docs/market.md)).
- **Claims you can check.** The final answer is split into claim sentences, and each one shows whether a URL or a defined `[n]` marker sits in that same sentence. The Board shows coverage and every uncited claim; `vic citations <id>` and the evidence bundle carry the same. An opt-in `citations` check fails a task below a minimum coverage. This is extraction, not entailment: the view itself never fetches a page, and it does not check that the page supports the claim. A separate opt-in `retrieval` check fetches the cited **public** URLs and reports how many load, plus an advisory lexical overlap — reachability, never support. A third opt-in check, `support`, fetches the cited pages, sends bounded excerpts to an independent reviewer, and fails below a share of claims the reviewer marks supported. It is full-scope, fails closed, and is labelled model judgement, not proof ([`docs/citations.md`](docs/citations.md), [`docs/retrieval.md`](docs/retrieval.md), [`docs/support.md`](docs/support.md)).
- **Deep research, bounded.** "Deep research …" or "literature review …" runs one of three vetted plans — general (scope, evidence, critique), source comparison (criteria, options, counter) or dataset/statistics (definitions, data, checks) — chosen from the request with no model call and pinned on the task so renewals keep the same shape. A general request that names 2–3 explicit sub-questions (numbered lines, or bullets that are all questions) splits its evidence into one part per sub-question, pinned in task meta too. The evidence parts cite their findings, then one synthesized answer runs under a citations-and-review contract. A normal research question stays a single task ([`docs/research.md`](docs/research.md)).
- **Standing research.** A watch re-runs one research question daily or weekly at a host-local time. Each firing starts a fresh deep, web-capable conversation with a citation check that understands a clearly labelled “nothing changed” week and a review; it also receives the previous accepted report as a bounded, untrusted baseline, and the Watch dialog / `vic watch` / `/v1/watches` show a deterministic diff of cited sources and citation coverage between the last two completed runs. A bounded source memory reads the last 50 completed answers to show recurring sources, what is new or absent in the latest completed run, and what returned after a gap. A watch can opt in to Telegram delivery, which uses the existing private-chat allowlist and a durable retrying outbox; reports otherwise stay in Home. Runs never stack, missed slots catch up once, and a failed run never becomes the baseline. Changing a watch needs a full-scope device ([`docs/watches.md`](docs/watches.md)).
- **Telegram, without a public listener.** Set a bot token and an allowlist of private chat ids; the daemon long-polls Telegram, frames messages into the same conversations, and forwards reports and cards. Voice notes are transcribed when speech-to-text is configured. The bridge is standard scope only. See [`docs/telegram.md`](docs/telegram.md).
- **WeChat, through an official account.** A second, opt-in callback listener serves only the Official Account callback on `127.0.0.1:7421`, behind your own HTTPS proxy. It verifies the official signature, decrypts safe-mode messages, answers the URL check, and serves only allowlisted OpenIDs. Forward an article card or send a paper link; the reply carries the saved record and recall reasons. With `VICBOT_WECHAT_CHAT=1`, allowlisted text also becomes ordinary conversation (`/new`, `/status`, follow-ups) while explicit `/paper` and `/read` stay paper commands. Article pages are not fetched unless you send `/read <link>` or set `VICBOT_WECHAT_READ_ARTICLES=1` (Tencent's robots/AUP). A briefing report returns in chat only when the account is a verified enterprise subject with customer-service permission (AppSecret); a personal-subject account gets the passive reply and reads the report in VicBot. No unofficial personal-WeChat protocol, hook or password login. See [`docs/wechat.md`](docs/wechat.md).
- **WeChat ClawBot, without a public endpoint.** `vic clawbot login` prints a QR code, `~/.vicbot/weixin-bot.json` keeps the resulting bot token at mode `0600`, and the daemon long-polls Tencent's iLink API. There is no domain, callback URL, trusted IP or inbound port. Messages use the same conversations, memory, task engine and paper inbox; only allowlisted user ids are served, and the QR owner is added automatically. See [`docs/clawbot.md`](docs/clawbot.md).
- **Quote any message.** Hover a message (yours or VicBot's) and click Quote; select part of it first to quote only that part. The worker receives the quoted text, and quoting a conversation's message sends your reply there.
- **Visible progress, without the noise.** Each task gets a live card in the chat: what it is doing now in plain words ("Searching the web: …", "Reading …", "Running `bun test`"), the last few steps, a clock, and Details/Message/Stop. Raw output stays in the task's timeline. The card shrinks to one line when the task ends.
- **Current facts come from the web.** Questions about availability, eligibility, prices, policy or news route to at least standard effort and to a harness with web search (omp today). Set "About you" (or `vic profile`) once so every task knows where you are and who you work for.
- **Three harnesses, picked by manifest.** pi for quick work, codex for exploratory and complex work, omp for heavy work. The mapping lives in `harness/*.json`, not in code. **Settings → Execution engines** adds customer-controlled defaults for worker, chair, independent review and tuning; a worker's route/effort choice overrides its role default, while explicit `@engine`, availability and required capabilities still win.
- **Verdicts, not guesses.** Every run ends by filing `.vicbot/verdict.json` (or a `<verdict>` tag when it can't write files): pass, rework, fail, human, overflow or handoff.
- **The worker never checks itself.** Deterministic checks run first, then a judge review — another harness when one is installed, the worker's own only as a labeled last resort. If no reviewer can run, the task blocks with a card instead of passing; a reviewer that files no verdict fails the check. See [`docs/verification.md`](docs/verification.md).
- **Memory that says where it came from.** Short facts and a rebuildable conversation state answer “where were we?”; archiving or losing an executor session does not erase the objective, agreed facts, progress or pending steps. Long notes answer “what material do I have?” and carry person/model/plugin/external provenance plus a source task, message or Library record. A note whose key or subject matches the task is included in full; other relevant notes come from a derived SQLite FTS5 index over bounded chunks (900 characters, CJK bigrams, shared terms named). Research, life and general recall areas stay separate, alongside project/global scope. **Settings → Memory** lists long and short entries directly for browsing, filtering, correcting, changing scope, stopping recall and reading revisions; search is optional. The Board also shows **What this answer used**. `manifest.md` is the human index and `manifest.json` records chunking, note hashes and index status; files stay authoritative and the index rebuilds when they change. Inspect with `vic memory` or `GET /v1/memory` and `/v1/memory/search`. The host commits model/plugin memory only after acceptance; an explicit “remember…” saves your own words immediately. Person notes preserve your words, model notes remain unverified claims, and plugin notes remain tied to their source checks ([`docs/memory.md`](docs/memory.md)).
- **Fixed templates per bot.** Each role (explore, build, operate, verify, chair, tune) has a frozen protocol and a tunable policy. Generation 1 is frozen on first boot. The keeper later proposes small policy edits that go on trial and are promoted only when they pass more often. Every run records its template hash.
- **Cache-friendly context.** A stable prefix (no ids, no clock) keeps prompt caches warm; the clock and new messages go in the volatile tail. Cached tokens are recorded per run and shown as a cache-hit rate.

The current plan and known gaps are in [`docs/product-roadmap.md`](docs/product-roadmap.md); the original design record is [`docs/vicbot-design.html`](docs/vicbot-design.html).

## Setup

Requires [Bun](https://bun.sh) 1.3 or later, plus any of these CLIs on `PATH`, each signed in:

| Harness | Install | Used for |
|---|---|---|
| `pi` | pi coding agent (1.5+) | quick tasks on any route |
| `codex` | Codex CLI (0.170+) | explore and operate at standard effort, planning (chair), reviews |
| `omp` | omp (19+) | build at standard and deep effort, any deep task, and tasks that need web search |

A harness declares web search with `"capabilities": { "web": true }` in its manifest. codex is marked `false` because hosted web search does not work through a custom model provider; set it to `true` if yours supports it.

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
see [`docs/daemon.md`](docs/daemon.md#single-file-build).

To keep it running, generate a service definition, or install one after reviewing the printed plan:

```sh
vic service print --platform linux|macos|windows --out <file>
vic service install --yes      # current host; plan is shown first
vic service status             # installed, running, stopped or unknown
vic service uninstall --yes    # removes only the generated definition
vic doctor                     # read-only preflight; --json for machines
```

`print` and `--out` register nothing. `install --yes` writes the definition with mode `0600` and calls this host's user-level manager. `uninstall --yes` never deletes `$VICBOT_HOME`. See [`docs/daemon.md`](docs/daemon.md).

The daemon takes an exclusive lock on its data directory (a second one exits 2), drains on SIGTERM, and recovers interrupted tasks on restart. Run `vic doctor` for a read-only preflight of the daemon, authentication, harness mapping, data directory, lock, event log and service file; `--json` gives the same report to a script. See [`docs/doctor.md`](docs/doctor.md) and [`docs/daemon.md`](docs/daemon.md).

For Telegram, create a bot with @BotFather, message it `/id`, then start with the token and that chat id. Only those private chats are served; long polling needs no public URL:

```sh
VICBOT_TELEGRAM_TOKEN=123456:ABC... VICBOT_TELEGRAM_CHATS=123456789 bun start
```

`vic service print` and `vic service install` bake these variables into the service file when they are set, so regenerate it after changing them; the file then contains the token, so keep it private.

For voice, set `VICBOT_ASR_URL` (and optionally `VICBOT_ASR_API_KEY`, `VICBOT_ASR_MODEL` and
`VICBOT_ASR_LANGUAGE`) before starting. OpenAI's endpoint is used automatically when only
`OPENAI_API_KEY` is set. The service generator preserves these settings; the browser microphone
needs HTTPS or localhost. See [`docs/voice.md`](docs/voice.md).

For WeChat, configure the Official Account's server URL to your public HTTPS host and path, then set `VICBOT_WECHAT_TOKEN`, `VICBOT_WECHAT_AES_KEY`, `VICBOT_WECHAT_APP_ID` and `VICBOT_WECHAT_PUBLIC_HOST`; the callback listener defaults to `127.0.0.1:7421` and must be reached only through your own proxy. Set `VICBOT_WECHAT_OPENIDS` from the id the bridge replies with, and optionally `VICBOT_WECHAT_APP_SECRET` for delayed replies and final reports on an account that Tencent permits to use the customer-service API. A personal-subject account cannot use that API; its report stays in VicBot. `VICBOT_WECHAT_REQUIRE_SAFE=1` rejects plaintext pushes; `VICBOT_WECHAT_READ_ARTICLES=1` enables automatic article-page reads (off by default); `VICBOT_WECHAT_CHAT=1` enables general conversation. See [`docs/wechat.md`](docs/wechat.md).

For WeChat ClawBot, no server configuration is needed. Run `vic clawbot login` on the daemon host,
scan the printed QR with WeChat, and the daemon picks up the session automatically. Send `/id` to
the bot if the owner id was not auto-detected, then `vic clawbot allow <id>`. `vic clawbot status`
shows the account and allowlist; `vic clawbot logout` removes the local session. See
[`docs/clawbot.md`](docs/clawbot.md).

The native Android and iPhone apps can also receive WeChat exports, links, and files through the
phone's share menu. See [`docs/mobile-sharing.md`](docs/mobile-sharing.md) for the share flow and
iOS signing requirements.

On first launch the mobile app offers **Direct** and **Relay**. For Direct, configure a username
and password under **Devices → Direct connection account**, start the daemon on a reachable LAN
interface (`VICBOT_HOST`), and enter the host IP and port on the phone. For Relay, enable the
[Tencent Cloud tunnel](deploy/tencent/README.md#mobile-relay) and use a **Devices** pairing link or
QR code. Pairing is finished in the app.

For Outlook, register a public-client Entra app with delegated Graph mail and calendar permissions, set `VICBOT_OUTLOOK_CLIENT_ID`, then run `vic outlook login`. The loopback daemon does not need a callback route. See [`docs/outlook.md`](docs/outlook.md).

Missing harnesses degrade instead of breaking: when only pi is installed, everything runs on pi and reviews run in a fresh pi session. When none is installed, tasks wait in "needs route" and say why.

## Using it

Type in the host chat. The router picks a route (explore, build or operate), an effort (quick, standard or deep) and a shape:

- `@codex …` (or `@pi`, `@omp`) designates a harness. A designated task never escalates.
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
vic clawbot login|status|logout | allow <user id>
                                     WeChat ClawBot QR login and allowlist; no public URL needed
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
`VICBOT_PUBLIC_URL` to the HTTPS proxy origin. Tokens are stored hashed; revoke devices from the same dialog. Over HTTPS — for example `tailscale serve --bg 7420` or a local Caddy/nginx proxy, with that host added to `VICBOT_ALLOWED_HOSTS` — the page can be installed as an app and caches its shell for offline opening. Plain `http://100.x.y.z:7420` is a browser client only: service workers require a secure context ([`docs/pwa.md`](docs/pwa.md)). Telegram (above) needs no pairing code: its numeric chat allowlist is the authorisation, and it never gets full scope.

Scopes:

- **full**: everything.
- **standard**: everything except pairing devices and full trust.
- **notify**: read, and answer questions.

Cards are first-answer-wins across devices.

## API contract

Every client — the web shell, the CLI, Telegram, the WeChat Official Account bridge, WeChat ClawBot and a native app — uses the same `/v1` API. The daemon serves an OpenAPI 3.1 document at `GET /v1/openapi.json`. That route is open because it contains route shapes, not conversation data; it is generated from the live route table, and contract tests fail if a served route, its scope, a `$ref` or an example drifts from the document.

[`docs/api.md`](docs/api.md) covers pairing, the three scopes, error envelopes, SSE reconnect semantics, pagination caps and the additive compatibility rule. Generate TypeScript types with the standard toolchain:

```sh
curl -fsS http://127.0.0.1:7420/v1/openapi.json -o vicbot-openapi.json
bunx openapi-typescript vicbot-openapi.json -o vicbot-api.d.ts
```

## Adding a harness

The quickest start is `vic harness init ./my-plugin`, then `vic harness check ./my-plugin` and `vic harness add ./my-plugin --yes`. It writes a starter manifest, stdio plugin and README, never overwrites an existing destination, and does not run the plugin. The default starter is Bun/TypeScript; add `--lang python` for a standard-library Python 3 starter and edit `entry.cmd` if your interpreter is not `python3` (`python` on Windows). The starter returns a fixed reply and files no verdict, so implement the turn before relying on it.

Third-party harnesses are stdio plugins: put a manifest and its program in `~/.vicbot/harness/<name>/` and run `vic harness reload` (or restart the daemon). A `stdio` entry runs any program that speaks the JSON-lines protocol (`hello` → `ready`, `turn` → `text`/`tool`/`usage`/`done`); relative command paths resolve against the manifest's own directory. `in-process` entries are reserved for the built-in adapters (pi, omp, codex, null). `serves` rules and `rank` decide which requests a harness takes.

Plugins hot-plug while the daemon runs. The daemon watches `~/.vicbot/harness/` and, about 1.5 seconds after a change, reloads only what changed: unchanged plugins keep their adapter and probe result, deleted or edited ones are unloaded, and running tasks finish on the adapter they started with (new selections fail over). A plugin is loaded only in a form you allowed: `vic harness add --yes`, `vic harness reload` and a daemon start allow what they load, and a plugin that appears or is edited by hand opens a card ("Load it" needs a full-scope device; "Ignore" is remembered until the plugin changes). `vic harness disable <id>` and `vic harness enable <id>` stop and resume loading any harness, built-ins included. Decisions are kept in `~/.vicbot/harness-state.json`, outside the plugin folder, so a plugin cannot allow itself.

The protocol, every manifest field, trust rules and a conformance checklist are in [`docs/harness-plugins.md`](docs/harness-plugins.md); a working plugin is in `examples/harness-echo/`. Reload rebuilds the registry off to the side and publishes it atomically: concurrent reloads serialize, a build error keeps the old registry, and running tasks keep the adapter they started with. It needs a full-scope device because it re-probes plugin code; `vic harness reload` calls the route. Before installing, run `vic harness check <dir>` (or an installed id): it validates the manifest, refuses in-process entries, probes the command, then drives one synthetic stdio turn in a temporary directory with a strict protocol reader — `ready` with a session before any output, a non-empty answer chunk (`text` or `done.text`), an explicit `done`, protocol-only stdout and no `error` before `done`, and exit code 0 after stdin closes. `--timeout` bounds the turn through `done`; the probe has its own fixed bound. The check executes the plugin as you, with your credentials, and is not a sandbox; its read-only policy is advisory. `--no-run` stops after the probe.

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
[`evals/bioinfo/README.md`](evals/bioinfo/README.md).

Notes:

- Restart the daemon after updating the code. It keeps its server modules in memory while the page bundle is rebuilt from disk, so a page can be newer than the server that answers it. The client fills in missing board lists and shows a restart hint instead of a blank panel, but features that need new server routes still need the restart.
- pi and omp have no sandbox. Their read trust is enforced by a read-only tool list; workspace trust relies on the tool list and the working root. codex uses its own sandbox.
- Add `.vicbot/` to the `.gitignore` of repos you point VicBot at; verdict files are written there.

## Telemetry

VicBot can send one anonymous usage summary a day: version, OS and CPU type, paired-device counts, which built-in agents and models ran, and run and task outcome counts. It never sends message text, prompts, titles, file paths, device names, third-party plugin ids or keys, and the collector keeps the country, not the IP address. Nothing is sent until you agree on the first-start card or with `vic telemetry on`; `vic telemetry preview` prints the exact next report, `vic telemetry off` stops it, and `DO_NOT_TRACK=1` or `VICBOT_TELEMETRY=0` overrides any answer. The collector is a small Cloudflare Worker in [`telemetry/`](telemetry/README.md); `VICBOT_TELEMETRY_URL` points a daemon at another one. Extension points for hosted editions (auth providers, a telemetry sink, the event bus) are described in [`docs/extending.md`](docs/extending.md).

## License

[Functional Source License 1.1, MIT Future License](LICENSE) (FSL-1.1-MIT). You may use, modify and redistribute VicBot for any purpose except a competing commercial product or service; each release becomes MIT two years after it is published. Versions published before this change remain under MIT. Contributions require the [CLA](CLA.md); see [`CONTRIBUTING.md`](CONTRIBUTING.md).
