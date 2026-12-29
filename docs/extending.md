# Extension points

These hooks let a hosted or commercial edition build on VicBot without changing the core. Each is a
plain in-process function; an edition imports VicBot and registers its own implementation before
`serve()` starts. The open-source daemon works without any of them.

| Hook | Module | Default | Use it for |
|---|---|---|---|
| `addAuthProvider(fn)` | `src/auth.ts` | none | Accept hosted account sessions (for example a signed JWT) as an `Actor`. Providers run only after the loopback and device-token checks fail, so they can add identities but never revoke one. A provider that throws denies the request. |
| `setTelemetrySink(fn)` | `src/telemetry.ts` | POST to `VICBOT_TELEMETRY_URL` | Send the daily `TelemetryReport` to your own collector. Consent and `DO_NOT_TRACK` still apply. |
| `bus.on(listener)` | `src/bus.ts` | the PWA stream | Mirror committed thread rows, task and card changes to cloud storage. Messages are emitted only after the SQLite write commits; SQLite stays the source of truth. |
| harness plugins | `~/.vicbot/harness/` | built-ins | Add agents as stdio plugins; see [`harness-plugins.md`](harness-plugins.md). |
| capability plugin contract | `src/capabilities/protocol.ts` | local validation | Define research and life workflows independently of executor selection. See [the v1 protocol](plugin-protocol.md). |
| plugin capability catalogue | `src/plugin-capabilities.ts` | built-in optional plugins | Discover install/config/connect state, channels, sources and bounded read-only actions. See [plugin-capabilities.md](plugin-capabilities.md). |

Keep these contracts small. A new hook is added when a second implementation actually needs it.
