# Update notifications

A tagged GitHub Release is the update source for packaged installs. The release workflow builds and
uploads the macOS, Windows, Android and iOS assets; the daemon checks GitHub's `releases/latest`
endpoint and compares its tag with the embedded `VERSION`.

## What receives an update

- **Daemon**: checks 10 seconds after boot, then every 30 minutes by default. A newer release opens
  one update card in VicBot's decision queue and emits an SSE `update` event.
- **Web / PWA**: receives the SSE event while connected, or reads the last status when opened. The
  banner offers the installer for the client's platform, not the daemon host's platform.
- **Android / iOS wrapper**: the bundled web client receives the same event and chooses `.apk` or
  `.ipa`. Rebuild `mobile/www` and the native wrapper when publishing a release.
- **Other paired devices**: receive the same SSE event regardless of scope. Reading the last update
  status needs a standard device; forcing a network check or applying a git update needs full scope.

The release push includes every asset name and URL. A phone therefore never downloads the macOS or
Windows installer merely because the daemon runs there. If a release has no matching asset (for
example, only architecture-specific Mac builds), the banner links to the release page instead of
guessing the CPU architecture.

## Configuration

| Variable | Default | Effect |
|---|---|---|
| `VICBOT_UPDATE_CHECK=0` | off | Disable automatic checks. |
| `VICBOT_UPDATE_INTERVAL_MINUTES` | `30` | Poll interval, clamped to 5 minutes – 7 days. |
| `VICBOT_UPDATE_REPO` | `vicscott/VicBot` for compiled installs | GitHub `owner/repo`. |
| `VICBOT_UPDATE_FEED_URL` | empty | Custom JSON feed; overrides the GitHub endpoint. |
| `VICBOT_AUTO_UPDATE=1` | off | Git checkouts only: apply a clean fast-forward while idle and restart. Packaged releases are never replaced in place. |

A git checkout follows its upstream branch unless a release feed is configured. A compiled install
has no `.git`, so it uses the release feed.

## Push boundary

The SSE push and update card are delivered whenever the daemon can reach GitHub and the client is
connected. A closed native app does **not** receive an OS-level notification yet: that requires a
push provider (APNs for iOS, FCM for Android), device-token registration and a daemon sender. The
current native wrapper shows the update banner on launch/resume and retains it until dismissed.
