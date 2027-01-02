# VicBot

VicBot is a personal research assistant that helps you pick up a project where you left off. It keeps your decisions, sources, and unfinished tasks together so you spend less time repeating background or chasing updates.

VicBot bundles the **Pi SDK** directly inside its executable — no separate Pi agent installation is required. Configure any model provider API key directly in **Settings → Models**.

## Install

### CLI (Linux / macOS / Windows)

```sh
# Via npm (prebuilt native binary, no Bun required)
npm install -g vicbot

# Via Bun
bun add -g vicbot

# Or directly from GitHub (requires Bun 1.3+)
bun add -g github:vicscott/VicBot

# Or standalone Linux / macOS binary via shell script
curl -fsSL https://raw.githubusercontent.com/vicscott/VicBot/main/scripts/install.sh | sh
```

Start the background service and print its local/LAN address:

```sh
vicbot start
vicbot url
```

### Desktop & Mobile Installers

Download the latest installers from [GitHub Releases](https://github.com/vicscott/VicBot/releases):

- **Windows (x64)**: `VicBot-*-Windows-x64-Setup.exe` or portable `.zip`
- **macOS (Apple Silicon / Intel)**: `VicBot-*-macOS-arm64.dmg` / `x64.dmg`
- **Android**: `VicBot-*-Android.apk`
- **iOS**: `VicBot-*-iOS-unsigned.ipa` (or open your VicBot host in Safari → Add to Home Screen)

### Run from source

```sh
bun install
bun start
```

## Multi-device & Network Access

By default, VicBot dynamically detects your machine's LAN IP and listens on all network interfaces (port `7420`) so both your computer and your phone on the same Wi-Fi can connect right away. Remote devices always require pairing.

- **Change bind address, port, or host display name**: Open **Settings → Devices & Connections** (no environment variables required).
- **Phone pairing**: Scan either a **LAN QR code** (same Wi-Fi) or an **Official Relay QR code** (cross-network).
- **Model setup**: Open **Settings → Models** and add any provider API key (DeepSeek, OpenAI, Anthropic, Google Gemini, OpenRouter, Moonshot, Zhipu, DashScope, SiliconFlow, or custom OpenAI-compatible).

Data is stored in `~/.vicbot/` by default.

[User guide](docs/guide.md) · [What's new](CHANGELOG.md) · [Paper library](docs/library.md) · [Memory](docs/memory.md) · [Autonomous task steps](docs/autonomy.md) · [Plugin protocol](docs/plugin-protocol.md) · [Plugin capabilities](docs/plugin-capabilities.md) · [Runtime isolation](docs/isolation.md) · [Contributing](CONTRIBUTING.md) · [License (FSL-1.1-MIT)](LICENSE)
