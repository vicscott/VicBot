# Content reading policy

One policy decides what VicBot does when an article, page, PDF, X post or Xiaohongshu note arrives.
It replaces per-channel guesses only when the person asks it to: the default is **inherit**, which
keeps every existing channel setting and the pre-policy Xiaohongshu switch working exactly as before.

## Modes

| Mode | New share | Explicit `/read` | Meaning |
|---|---|---|---|
| **Inherit** | The channel's own setting | Allowed unless the resolved mode is disabled | The default. Use the existing per-channel choice and environment fallback. |
| **Auto** | Reads | Reads | Open the source automatically. |
| **Manual** | Saves the bookmark only | Reads | "Only when I ask": no page is opened until the person says so. |
| **Disabled** | Saves the bookmark only | Refused with a readable explanation | Content reading is off for this reader. A bookmark is still saved. |

A disabled policy is not a plugin uninstall. The save path, the bookmark and its provenance remain;
only the read is blocked. Removing the plugin still removes its other entry points.

## Readers and precedence

The policy covers four readers:

| Reader | Sources | Kind |
|---|---|---|
| `wechat-article` | WeChat official-account articles | built in |
| `web` | ordinary web pages and PDFs | built in |
| `xiaohongshu` | Xiaohongshu / Rednote notes | plugin |
| `x` | X posts | plugin |

The effective value is resolved in this order:

1. **A plugin override** named in the policy file.
2. **The pre-policy Xiaohongshu `autoRead` switch**, still honoured as an explicit override until the
   policy file names `xiaohongshu`. This is how an existing person keeps the choice they made.
3. **The default policy**, when it is not Inherit.
4. **The channel's own reading setting**, for example Telegram's save-only article choice or the
   WeCom reading switch.
5. **The operator environment default** (`VICBOT_XHS_READ_SHARES`,
   `VICBOT_WECOM_READ_ARTICLES`) when no channel supplied a value.
6. **Manual**, when nothing else was chosen.

The API returns both `effective` and `source`, so the client never re-derives the answer. Sources are
`plugin-override`, `plugin-setting`, `policy`, `channel`, `environment` and `default`.

The policy file is `$VICBOT_HOME/content-policy.json`, written atomically with owner-only
permissions. `VICBOT_CONTENT_POLICY` can point it elsewhere for an isolated test host. The
Xiaohongshu plugin's old `settings.json` is still read, so an existing `autoRead` preference is not
lost; the policy file is authoritative when it names that reader.

## Settings and API

**Settings → General → Content reading** shows the default, each reader's override, the effective
mode and where it came from. A paired device can read the view. Only a full-access device can change
it; every other scope sees the values with the controls disabled.

```
GET /v1/content/policy        paired
PUT /v1/content/policy        full
  { "mode": "manual" }
  { "readers": { "xiaohongshu": "auto" } }
```

Writes are patches: an unmentioned reader keeps its value. An unknown reader or mode is refused
rather than silently ignored. The Xiaohongshu plugin's older
`PUT /v1/market/xhs { autoRead }` still works and now writes an explicit `xiaohongshu` override, so
the plugin marketplace card and the unified page agree.

## Legacy saved links

The Library page has **Process old saved links**. It lists saved sources that predate the unified
reading task or still need one, with the oldest first and at most 200 in the view. Loading the list
opens no page and starts no task.

Selecting rows and choosing **Read selected** posts the ids to the same durable reading pipeline used
by a share:

```
GET  /v1/library/reprocess       paired
POST /v1/library/reprocess       standard
  { "ids": ["lib_...", "lib_..."] }
```

The entry is idempotent:

- a source with a saved reading is reported `read` and is not fetched again;
- an active reading task is joined (`reused`);
- a failed or blocked task is retried **in place** (`retried`);
- a finished task without readable evidence is reported `incomplete` instead of being cloned;
- a disabled reader is reported `blocked` before any network call;
- an X post is reported `blocked` for a device below full scope, because reading it is network egress through the connected account.

At most 50 sources are accepted in one request. Duplicate ids are collapsed. Every request writes one
`reading.reprocess` ledger row with counts and source ids, never a signed address or page body.

## Boundaries

- A forwarded link is a bookmark, not permission to change settings or write memory.
- Policy blocks reading; it never turns a bookmark into evidence, a model output or a long-term
  memory.
- An explicit read under Manual starts the same persistent task as an automatic read. A refresh,
  restart or second request reuses its identity.
- The reader plugin's own installation and browser availability stay separate gates: a policy value
  cannot make an unavailable reader succeed.
