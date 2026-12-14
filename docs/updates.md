# Update notifications

A tagged GitHub Release is the update source for packaged installs. The release workflow builds and
uploads the macOS, Windows, Android and iOS installers, the four `vicbot-<os>-<arch>` command-line
executables, and a `SHA256SUMS` line for every asset. The daemon checks GitHub's `releases/latest`
endpoint and compares its tag with the embedded `VERSION`.

## What receives an update

- **Daemon**: checks 10 seconds after boot, then every 30 minutes by default. A newer release opens
  one update card in VicBot's decision queue and emits an SSE `update` event.
- **Web / PWA**: receives the SSE event while connected, or reads the last status when opened. The
  banner offers the installer for the client's platform, not the daemon host's platform.
- **Android / iOS wrapper**: the bundled web client receives the same event and chooses `.apk` or
  `.ipa`. Rebuild `mobile/www` and the native wrapper when publishing a release.
- **Other paired devices**: receive the same SSE event regardless of scope. Reading the last update
  status needs a standard device; forcing a network check, applying a git update or installing a
  release needs full scope.

The release push includes every asset name and URL. A phone therefore never downloads the macOS or
Windows installer merely because the daemon runs there. If a release has no matching asset (for
example, only architecture-specific Mac builds), the banner links to the release page instead of
guessing the CPU architecture.

## Installing it

The banner offers the one action this host can finish, and nothing it cannot:

| This host | The button | What happens |
|---|---|---|
| A compiled daemon — `vicbot-<os>-<arch>` in `~/.local/bin`, an unpacked tarball, any standalone build | **Install and restart** | Download, verify, self-test, swap, restart. |
| The daemon inside a macOS app bundle, or on Windows | **Download & open installer** | The download is checked and opened; the OS finishes the install. The daemon stops at `staged`. |
| No asset published for this host | *(no install button)* | The release-page link stays, and carries the reason on hover. |

The button follows the state machine
`checking → downloading → verifying → self-test → installing → restarting → done`, and ends in
`failed`, `cancelled` or `staged` when that is the honest outcome. Progress is a percentage while the
release publishes a size, and an indeterminate bar when it does not. Cancelling aborts the download
and deletes what arrived; it never edits a finished install.

What the daemon will not do:

- **Replace a program it does not own.** A bundle under a running app, or a Windows setup, belongs to
  the OS installer. Copying files behind it leaves two daemons fighting for one port, which is worse
  than one dialog.
- **Install without a checksum.** The release publishes `SHA256SUMS` beside the assets; a line that
  does not match deletes the download and changes nothing. A release with no checksum file is refused
  unless the caller passes `allowUnverified`, which `vic update install --allow-unverified` exposes.
- **Install a download it has not run.** The staged file is executed once and must report the target
  version. A wrong or missing version stops the swap and keeps the download for inspection.
- **Fetch over plain http**, except from loopback: an update replaces the executable, so TLS is not
  optional. Downloads are capped at 400 MB.
- **Leave nothing to fall back to.** The previous executable is kept beside the new one as
  `<name>.before-<version>`.

Asset names are a contract between `.github/workflows/release.yml` and `src/update-install.ts`: the
workflow publishes `vicbot-<os>-<arch>`, and the daemon looks for exactly that name. The browser asks
the daemon for `host.kind` and `host.binaryAsset` rather than guessing, and asks the release's asset
list whether that name exists — a newer version with nothing to install shows the download link, not a
button that would fail.

From a terminal, the same pipeline is `vic update install`, which prints each phase and exits
non-zero on failure. `vic update check` reports the release without installing anything.

## What the banner says

The banner states the version and, under it, up to four lines of the release body. A release body is
written for its own page — headings, installer filenames, a setup block for phones — so it is reduced
to the lines that read as changes: headings, code fences, numbered setup steps and any line naming a
published download are dropped, the remaining lines lose their Markdown and are clipped to one line
each. The release workflow therefore writes the changelog first and the install guide second; an
older release that only has a guide shows the version and its buttons, which is all there is to say.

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

Installing is unaffected by that gap: the desktop app and the browser can both update the daemon they
are talking to, because the work happens on the host, not in the page.
